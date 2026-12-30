use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};

use worker::*;

use crate::db;
use crate::models::{sha256_hex, validate_topic, PushSubscriptionRecord};

// Hard cap on concurrent WebSocket connections per topic. An attacker could
// otherwise sit on unlimited open sockets and pin DO memory. 256 leaves room
// for legitimate multi-tab/multi-device use while bounding the worst case.
const MAX_CONNECTIONS: usize = 256;

// Key under which the room remembers the topic it was created for, so the
// `alarm()` callback (which receives no request URL) can find it.
const TOPIC_KEY: &str = "topic";

#[durable_object]
pub struct TopicRoom {
    state: State,
    env: Env,
    connections: RefCell<Vec<WebSocket>>,
}

impl DurableObject for TopicRoom {
    fn new(state: State, env: Env) -> Self {
        Self {
            state,
            env,
            connections: RefCell::new(Vec::new()),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let url = req.url()?;
        let path = url.path();

        match &*path {
            "/connect" => self.handle_connect(&url).await,
            "/broadcast" => self.handle_broadcast(&mut req).await,
            "/alarm" => self.handle_alarm(&url).await,
            _ => Response::error("Not found", 404),
        }
    }

    // A snooze wake-up (#105) is the only push this worker sends on its own
    // clock. The alarm is one per topic, armed at the earliest pending `until`.
    // When it fires, re-send the stored message to exactly the subscriptions
    // that snoozed it, then re-arm for the next `until`.
    async fn alarm(&self) -> Result<Response> {
        let topic = match self.state.storage().get::<String>(TOPIC_KEY).await {
            Ok(Some(t)) => t,
            _ => return Response::ok("no-topic"),
        };
        let now = (Date::now().as_millis() / 1000) as i64;
        self.run_snooze_wakeup(&topic, now).await?;
        Response::ok("ok")
    }
}

impl TopicRoom {
    async fn handle_connect(&self, url: &Url) -> Result<Response> {
        if self.connections.borrow().len() >= MAX_CONNECTIONS {
            return Response::error("Too Many Connections", 429);
        }

        let topic = url
            .query_pairs()
            .find(|(k, _)| k == "topic")
            .map(|(_, v)| v.to_string());
        let since = db::parse_since(
            url.query_pairs()
                .find(|(k, _)| k == "since")
                .map(|(_, v)| v)
                .as_deref(),
        );

        // A message-id cursor must resolve before we accept the socket: a bad
        // id is a 400, not a live socket that silently missed the gap. The
        // JSON poll path makes the same check.
        let mut cursor_row: Option<(i64, i64)> = None;
        if let (Some(db::Since::MessageId(id)), Some(topic)) = (&since, &topic) {
            if let Ok(database) = self.env.d1("DB") {
                match db::resolve_cursor(&database, topic, id).await? {
                    Some(row) => cursor_row = Some(row),
                    None => return Response::error("since invalid", 400),
                }
            }
        }

        let pair = WebSocketPair::new()?;
        let server = pair.server.clone();
        let client = pair.client;

        server.accept()?;

        // Register before replaying history. A publisher can now either find
        // this socket in the broadcast list or have its message included in the
        // replay, eliminating the otherwise unavoidable subscribe/publish gap.
        self.connections.borrow_mut().push(server.clone());

        if let Some(topic) = &topic {
            // Remember the topic so the alarm callback can find it.
            if let Err(e) = self.state.storage().put(TOPIC_KEY, topic.clone()).await {
                console_log!("DO: could not remember topic: {:?}", e);
            }
        }

        if let (Some(topic), Some(since)) = (&topic, &since) {
            if validate_topic(topic).is_ok() {
                if let Ok(database) = self.env.d1("DB") {
                    let replay = match since {
                        db::Since::All => db::get_messages_since(&database, topic, 0).await,
                        db::Since::Timestamp(ts) => {
                            db::get_messages_since(&database, topic, *ts).await
                        }
                        db::Since::MessageId(_) => match cursor_row {
                            Some((created_at, rowid)) => {
                                db::get_messages_after_row(&database, topic, created_at, rowid)
                                    .await
                            }
                            None => Ok((Vec::new(), false)),
                        },
                    };
                    // The WS replay shares the same 500-message cap as the JSON
                    // poll. `truncated` has no meaning over a socket; the page
                    // bootstraps from the capped poll and then streams live.
                    if let Ok((messages, _truncated)) = replay {
                        for message in messages {
                            let json = serde_json::to_string(&message)?;
                            // A failed send is harmless: broadcast cleanup will
                            // remove the stale socket on its next delivery.
                            let _ = server.send_with_str(&json);
                        }
                    }
                }
            }
        }

        Response::from_websocket(client)
    }

    async fn handle_broadcast(&self, req: &mut Request) -> Result<Response> {
        let json = req.text().await?;

        // Fan out to all connected WebSockets, remove dead ones
        self.connections.borrow_mut().retain(|ws| {
            ws.send_with_str(&json).is_ok()
        });

        Response::ok("ok")
    }

    /// Re-arm the room's single alarm at the earliest pending snooze on the
    /// topic (or clear it when nothing is snoozed). Called after a snooze is
    /// scheduled and again after a wake-up delivers.
    async fn handle_alarm(&self, url: &Url) -> Result<Response> {
        let topic = match url
            .query_pairs()
            .find(|(k, _)| k == "topic")
            .map(|(_, v)| v.to_string())
        {
            Some(t) if validate_topic(&t).is_ok() => t,
            _ => return Response::error("topic invalid", 400),
        };

        if let Err(e) = self.state.storage().put(TOPIC_KEY, topic.clone()).await {
            console_log!("DO: could not remember topic: {:?}", e);
        }

        let db = self.env.d1("DB")?;
        self.arm_at_earliest(&db, &topic).await
    }

    async fn arm_at_earliest(&self, db: &D1Database, topic: &str) -> Result<Response> {
        match db::earliest_snooze_until(db, topic).await {
            Ok(Some(until)) => {
                // set_alarm takes a *relative* offset (ms from now). Never arm
                // in the past — that would fire immediately and spin.
                let offset_ms = snooze_offset_ms(until);
                self.state.storage().set_alarm(offset_ms).await?;
                Response::ok("armed")
            }
            Ok(None) => {
                self.state.storage().delete_alarm().await?;
                Response::ok("cleared")
            }
            Err(e) => {
                console_log!("DO: snooze alarm read failed: {:?}", e);
                Response::error("alarm read failed", 500)
            }
        }
    }

    async fn run_snooze_wakeup(&self, topic: &str, now: i64) -> Result<()> {
        let db = self.env.d1("DB")?;
        let due = db::get_due_snoozes(&db, topic, now).await?;
        if due.is_empty() {
            // Fired with nothing due (clock skew, a replaced `until`): just
            // re-arm at the next pending time rather than spinning.
            return self.arm_and_forget(&db, topic).await;
        }

        let subscriptions = db::get_push_subscriptions(&db, topic).await?;
        let by_hash: HashMap<String, PushSubscriptionRecord> = subscriptions
            .into_iter()
            .map(|s| (sha256_hex(&s.endpoint), s))
            .collect();

        // Group the due rows by message id, keeping the endpoint_hash list.
        let mut per_message: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for row in &due {
            per_message
                .entry(row.message_id.clone())
                .or_default()
                .push(row.endpoint_hash.clone());
        }

        let paused = crate::budget::is_paused(&db, now).await?;
        let mut kept_for_pause = false;

        for (message_id, hashes) in per_message {
            // The snooze of a pruned message is a no-op: drop the rows.
            let msg = match db::get_message(&db, topic, &message_id).await? {
                Some(m) => m,
                None => {
                    for h in &hashes {
                        let _ = db::delete_push_snooze(&db, topic, h, &message_id).await;
                    }
                    continue;
                }
            };

            // Only still-registered subscriptions get a wake-up; unsubscribed
            // rows are dropped.
            let live: HashSet<String> = by_hash.keys().cloned().collect();
            let mut due_subs: Vec<PushSubscriptionRecord> = Vec::new();
            for h in &hashes {
                if let Some(sub) = by_hash.get(h) {
                    due_subs.push(sub.clone());
                } else if !live.contains(h) {
                    let _ = db::delete_push_snooze(&db, topic, h, &message_id).await;
                }
            }

            if due_subs.is_empty() {
                continue;
            }

            let n = due_subs.len() as i64;
            let (scheduled, skipped_now): (i64, i64) = if paused && msg.priority < 5 {
                // The origin is paused: a snooze wake-up waits, it does not
                // jump the queue (#61).
                kept_for_pause = true;
                (0, n)
            } else if paused && msg.priority == 5 {
                // A fire-alert still goes out during a pause, but only once.
                (if n > 0 { 1 } else { 0 }, (n - 1).max(0))
            } else {
                (n, 0)
            };

            if scheduled > 0 {
                let snapshot =
                    crate::budget::apply_schedule(&db, now, scheduled, skipped_now).await?;
                let to_attempt: Vec<PushSubscriptionRecord> =
                    due_subs.into_iter().take(scheduled as usize).collect();
                let env = self.env.clone();
                let msg = msg.clone();
                let day = snapshot.day.clone();
                if let Err(e) =
                    crate::webpush::send_push_to_topic_redelivery(&env, &msg, &to_attempt, &day)
                        .await
                {
                    console_log!("Snooze wake-up push error: {:?}", e);
                }
                // Delivered (attempted) rows are spent; skipped rows stay.
                for sub in &to_attempt {
                    let _ = db::delete_push_snooze(
                        &db,
                        topic,
                        &sha256_hex(&sub.endpoint),
                        &message_id,
                    )
                    .await;
                }
            } else if skipped_now > 0 {
                // Record the deliberate skip against the budget, keep the rows.
                let _ = crate::budget::apply_schedule(&db, now, 0, skipped_now).await;
            }
        }

        if kept_for_pause {
            // Wait out the pause, then try again. One short re-arm, not a spin:
            // the pause is ~60s, and the alarm fires once more at the same
            // earliest `until` (still past due). set_alarm takes a relative
            // offset, so this is "PAUSE_SECS from now".
            self.state
                .storage()
                .set_alarm(crate::budget::PAUSE_SECS * 1000)
                .await?;
        } else {
            self.arm_and_forget(&db, topic).await?;
        }
        Ok(())
    }

    async fn arm_and_forget(&self, db: &D1Database, topic: &str) -> Result<()> {
        match db::earliest_snooze_until(db, topic).await {
            Ok(Some(until)) => {
                let offset_ms = snooze_offset_ms(until);
                self.state.storage().set_alarm(offset_ms).await?;
            }
            Ok(None) => {
                self.state.storage().delete_alarm().await?;
            }
            Err(e) => {
                console_log!("DO: snooze re-arm failed: {:?}", e);
            }
        }
        Ok(())
    }
}

/// Ask the topic's Durable Object room to re-arm its alarm at the earliest
/// pending snooze. Used from the snooze POST handler.
pub async fn arm_snooze_alarm(env: &Env, topic: &str) -> Result<()> {
    let stub = env.durable_object("TOPIC_ROOM")?.id_from_name(topic)?.get_stub()?;
    let url = format!("https://do/alarm?topic={}", topic);
    let req = Request::new_with_init(&url, &RequestInit::new())?;
    stub.fetch_with_request(req).await?;
    Ok(())
}

/// Milliseconds-from-now to the wake-up instant. `set_alarm` takes a relative
/// offset, so this is `until - now`, floored at one second so a past `until`
/// (clock skew, a replaced row) still fires once rather than spinning.
fn snooze_offset_ms(until: i64) -> i64 {
    let now_ms = Date::now().as_millis() as i64;
    (until.saturating_mul(1000) - now_ms).max(1000)
}

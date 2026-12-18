use std::cell::RefCell;

use worker::*;

use crate::{db, models::validate_topic};

// Hard cap on concurrent WebSocket connections per topic. An attacker could
// otherwise sit on unlimited open sockets and pin DO memory. 256 leaves room
// for legitimate multi-tab/multi-device use while bounding the worst case.
const MAX_CONNECTIONS: usize = 256;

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
            _ => Response::error("Not found", 404),
        }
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
}

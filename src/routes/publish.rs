use uuid::Uuid;
use worker::*;
use worker::wasm_bindgen::JsValue;

use crate::budget::BudgetSnapshot;
use crate::db;
use crate::models::{
    is_icon_url, normalize_tags, resolve_icon, valid_author, valid_language_tag, valid_message_id,
    validate_topic, Message, PushSubscriptionRecord, ICON_MAX_BYTES,
};

// ntfy 2.28 field caps. Titles and tags are fan-out amplifiers: every
// subscriber's Web Push carries them, so an unbounded header inflates every
// fan-out. Byte length, not character length (matches ntfy and how FCM counts).
pub const TITLE_MAX_BYTES: usize = 1024;
const TAGS_MAX_BYTES: usize = 512;
pub const PLAINTEXT_MAX_BYTES: usize = 8192;
pub const ENCRYPTED_MAX_BYTES: usize = 16384;

/// Everything a publish needs, independent of how it arrived (HTTP headers on
/// `POST /:topic`, or arguments to the MCP `post_message` tool).
#[derive(Debug, Default)]
pub struct PublishInput {
    pub topic: String,
    pub body: String,
    pub encrypted: bool,
    pub title: Option<String>,
    pub tags: Option<String>,
    pub click: Option<String>,
    pub image: Option<String>,
    pub markdown: bool,
    pub language: Option<String>,
    /// X-Icon: an explicit bundled icon name or emoji. Resolved against the
    /// closed map (falling back to X-Tags) before it is stored on the message.
    pub icon: Option<String>,
    pub priority: u8,
    /// Store and broadcast, but do not fan out Web Push (X-Push: 0).
    pub push_off: bool,
    pub author: Option<String>,
    pub reply_to: Option<String>,
    /// X-Replaces: the id of the message this one is an edit of. The server
    /// performs the whole edit in the insert's transaction: the new message
    /// inherits the old one's author and reply_to (unless given), the old one
    /// is deleted, and its claim, replies and completion markers move to the
    /// new id. Messages are otherwise immutable, which is why an edit is a
    /// republish at all.
    pub replaces: Option<String>,
}

/// A publish the caller asked for wrongly: (HTTP status, message). The message
/// strings are part of the HTTP API (`title too long`, ...), so keep them.
#[derive(Debug)]
pub enum PublishError {
    Invalid(u16, String),
    Internal(Error),
}

impl From<Error> for PublishError {
    fn from(e: Error) -> Self {
        PublishError::Internal(e)
    }
}

impl From<serde_json::Error> for PublishError {
    fn from(e: serde_json::Error) -> Self {
        PublishError::Internal(e.into())
    }
}

fn invalid(status: u16, msg: &str) -> PublishError {
    PublishError::Invalid(status, msg.to_string())
}

pub struct Published {
    pub msg: Message,
    /// Web Push requests this publish scheduled.
    pub scheduled: i64,
    pub paused: bool,
    pub snapshot: BudgetSnapshot,
    /// The publisher set X-Icon but the value did not resolve to a bundled
    /// name; the response echoes `X-Icon-Ignored: 1` so a script can see it.
    pub icon_ignored: bool,
}

/// Validate the content fields. The caps apply to the plaintext path only —
/// E2EE publishes ignore content headers (the plaintext lives inside the
/// envelope), and their size stays bounded by the body ceiling.
fn validate(input: &PublishInput) -> std::result::Result<(), PublishError> {
    validate_topic(&input.topic).map_err(|e| PublishError::Invalid(400, e.to_string()))?;
    let max_body = if input.encrypted { ENCRYPTED_MAX_BYTES } else { PLAINTEXT_MAX_BYTES };
    if input.body.len() > max_body {
        return Err(invalid(413, "Payload Too Large"));
    }
    if input.replaces.as_deref().is_some_and(|r| !valid_message_id(r)) {
        return Err(invalid(400, "replaces invalid"));
    }
    // Routing metadata is checked for encrypted messages too: on an encrypted
    // board it is what the server coordinates on (task tags, opaque name
    // tokens, reply links), while the content stays inside the envelope.
    if input.tags.as_deref().is_some_and(|t| t.len() > TAGS_MAX_BYTES) {
        return Err(invalid(400, "tags too long"));
    }
    if input.author.as_deref().is_some_and(|a| !valid_author(a)) {
        return Err(invalid(400, "author invalid"));
    }
    if input.reply_to.as_deref().is_some_and(|r| !valid_message_id(r)) {
        return Err(invalid(400, "reply_to invalid"));
    }
    // X-Icon is a closed map of bundled names: cap the value, refuse control
    // characters, and reject URL shapes outright (a URL here would be fetched
    // by every subscriber's browser when the toast is shown).
    if let Some(icon) = input.icon.as_deref() {
        if icon.len() > ICON_MAX_BYTES {
            return Err(invalid(400, "icon invalid"));
        }
        if icon.chars().any(|c| c.is_control()) {
            return Err(invalid(400, "icon invalid"));
        }
        if is_icon_url(icon) {
            return Err(invalid(400, "icon url not allowed"));
        }
    }
    if input.encrypted {
        return Ok(());
    }
    if input.title.as_deref().is_some_and(|t| t.len() > TITLE_MAX_BYTES) {
        return Err(invalid(400, "title too long"));
    }
    // A publisher who set X-Language meant it: reject a bad tag rather than
    // silently dropping it (same rule as over-long titles and tags).
    if input.language.as_deref().is_some_and(|l| !valid_language_tag(l)) {
        return Err(invalid(400, "language invalid"));
    }
    Ok(())
}

/// The one plaintext message an encrypted board accepts: a task's completion
/// marker, whose body is only the task's id (a random UUID). The server must
/// read it to know a task is done, and it reveals nothing else.
pub fn is_plain_done_marker(input: &PublishInput) -> bool {
    !input.encrypted
        && input.title.is_none()
        && input.click.is_none()
        && input.image.is_none()
        && input.tags.as_deref().and_then(normalize_tags).as_deref() == Some("todo,done")
        && valid_message_id(input.body.trim())
}

pub const LOCKED_BOARD_REFUSAL: &str = "this board is end-to-end encrypted: it accepts only \
encrypted messages. Agents connect with the board key in an `X-Pigeon-Key: <passphrase>` header \
(or `?key=<passphrase>` on the URL; see /skills/pigeon-setup/SKILL.md) or through the Pigeon \
bridge; people use the web app with the board's passphrase.";

/// The one publish path: validate, store (assigning `seq`), broadcast to
/// WebSocket subscribers, and schedule the budgeted Web Push fan-out.
pub async fn publish(
    env: &Env,
    ctx: &Context,
    input: PublishInput,
) -> std::result::Result<Published, PublishError> {
    validate(&input)?;
    let d1 = env.d1("DB")?;
    let locked = db::topic_is_e2ee(&d1, &input.topic).await?;
    if !input.encrypted && !is_plain_done_marker(&input) && locked {
        return Err(invalid(403, LOCKED_BOARD_REFUSAL));
    }
    // An encrypted message proves the board is meant to be encrypted, so the
    // first one locks it. Otherwise a board that has only ever been used from
    // the web app stays open to plaintext, and an agent whose key header never
    // arrives is served as a plain board and writes readable messages on it.
    if input.encrypted && !locked {
        db::set_topic_e2ee(&d1, &input.topic, (Date::now().as_millis() / 1000) as i64).await?;
    }
    let topic = input.topic;

    // An edit inherits what the editor did not restate. The web UI sends only
    // X-Replaces: an author like "Claude 🐦" cannot travel in a browser header
    // (fetch refuses non-Latin-1 header values, and Latin-1 ones arrive
    // mis-decoded), so the server copies it from the row it is replacing.
    let replaced = match input.replaces.as_deref() {
        Some(old) => db::get_message(&d1, &topic, old).await?,
        None => None,
    };
    let (input_author, input_reply_to) = match &replaced {
        Some(old) => (
            input.author.or_else(|| old.author.clone()),
            input.reply_to.or_else(|| old.reply_to.clone()),
        ),
        _ => (input.author, input.reply_to),
    };

    // For E2EE the content lives inside the ciphertext: the server stores a
    // fixed title and drops the content headers. It keeps the routing
    // metadata the client chose to send in the clear — tags, author and
    // reply_to — which on an encrypted agent board are task-structure tags
    // and opaque tokens (see bridge/pigeon-bridge.mjs).
    let (title, tags, click, image, markdown, language, author, reply_to) = if input.encrypted {
        (
            Some("[encrypted]".to_string()),
            input.tags.as_deref().and_then(normalize_tags),
            None,
            None,
            false,
            None,
            input_author.map(|a| a.trim().to_string()),
            input_reply_to,
        )
    } else {
        (
            input.title,
            input.tags.as_deref().and_then(normalize_tags),
            input.click,
            input.image,
            input.markdown,
            input.language,
            input_author.map(|a| a.trim().to_string()),
            input_reply_to,
        )
    };

    // A reply must answer a message that exists on this topic: a dangling
    // reply_to renders as a thread with no root. An edit is the exception: it
    // carries its original reply_to, and the parent may have been deleted
    // since — the edit must not fail over that, so the link is dropped.
    let mut reply_to = reply_to;
    if let Some(parent) = reply_to.as_deref() {
        if db::get_message(&d1, &topic, parent).await?.is_none() {
            if input.replaces.is_none() {
                return Err(invalid(400, "reply_to not found"));
            }
            reply_to = None;
        }
    }

    let now = Date::now().as_millis() / 1000;

    // Resolve the shade icon from X-Icon (wins) then X-Tags. The result is a
    // bundled name or None; the service worker maps it and never fetches a
    // third party. For E2EE it rides as delivery metadata next to priority and
    // tags (same leak class as X-Tags), not inside the ciphertext.
    let (icon, icon_ignored) = resolve_icon(input.icon.as_deref(), input.tags.as_deref());

    let mut msg = Message {
        id: Uuid::new_v4().to_string(),
        topic: topic.clone(),
        title,
        message: input.body,
        priority: input.priority.clamp(1, 5),
        tags,
        click,
        image,
        markdown,
        encrypted: input.encrypted,
        language,
        icon,
        seq: None,
        author,
        reply_to,
        created_at: now as i64,
    };
    let priority = msg.priority;
    let push_off = input.push_off;

    // Insert into D1 — with the edit's delete and re-key in the same
    // transaction, so a failure leaves neither a half-moved thread nor two
    // copies of the message.
    msg.seq = Some(db::insert_message(&d1, &msg, input.replaces.as_deref()).await?);
    // Opportunistic receipt retention (§56): delete rows older than 24h for this
    // topic at the start of the publish. No cron, no Queue — this rides the
    // publish that already touches the table.
    if let Err(e) = db::prune_old_push_receipts(&d1, &topic, now as i64 - 24 * 3600).await {
        console_log!("Receipt retention failed: {:?}", e);
    }
    // Same opportunistic retention for engagement rows (#66).
    if let Err(e) = db::prune_old_push_engagement(&d1, &topic, now as i64 - 24 * 3600).await {
        console_log!("Engagement retention failed: {:?}", e);
    }

    // Broadcast to WebSocket subscribers via Durable Object
    let namespace = env.durable_object("TOPIC_ROOM")?;
    let stub = namespace.id_from_name(&topic)?.get_stub()?;
    let broadcast_body = serde_json::to_string(&msg)?;

    let do_headers = Headers::new();
    do_headers.set("Content-Type", "application/json")?;
    let mut do_init = RequestInit::new();
    do_init
        .with_method(Method::Post)
        .with_headers(do_headers)
        .with_body(Some(JsValue::from_str(&broadcast_body)));
    let do_req = Request::new_with_init("https://do/broadcast", &do_init)?;
    match stub.fetch_with_request(do_req).await {
        Ok(resp) => {
            if resp.status_code() != 200 {
                console_log!("DO broadcast returned status {}", resp.status_code());
            }
        }
        Err(e) => {
            console_log!("DO broadcast failed: {:?}", e);
        }
    }

    // The edit deleted the old row: tell open clients, in the same event
    // shape as DELETE /:topic/messages/:id. New copy first, then the delete —
    // the order the web UI's republish handling expects. `replaced_by` lets a
    // client re-point what the server just re-keyed (replies, done markers)
    // without re-reading history.
    if let Some(old) = replaced {
        let event = serde_json::json!({
            "deleted": true,
            "id": old.id,
            "topic": topic,
            "replaced_by": msg.id,
        });
        if let Err(e) = broadcast(env, &topic, &event.to_string()).await {
            console_log!("DO replace broadcast failed: {:?}", e);
        }
    }

    // Web Push fan-out, budgeted (#61). The origin budget counts attempts, not
    // deliveries: D1 inserts and WebSocket broadcasts are never counted (Chrome
    // cannot see them). Count the allowlisted subscriptions first, decide how
    // many this publish will actually try, record the optimistic add, then hand
    // the delivery to wait_until so a slow push service never stalls the
    // response. The response carries this publish's attempt count, the day's
    // count, and the receipts URL.
    let subscriptions = crate::webpush::prepare_subscriptions(env, &topic).await?;
    let n = subscriptions.len() as i64;

    let now_secs = now as i64;
    let paused = crate::budget::is_paused(&d1, now_secs).await?;
    let (scheduled, skipped_now): (i64, i64) = if push_off {
        // X-Push: 0 is the off switch a shared origin needs once the count is
        // high. Store + broadcast, never fan out; priority 5 does not override
        // a header the publisher typed.
        (0, n)
    } else if paused && priority < 5 {
        // The origin is paused (a push service 429'd within the last minute):
        // store + broadcast, do not feed a classifier that already answered.
        (0, n)
    } else if paused && priority == 5 {
        // A fire-alert still goes out during a pause, but only once — the first
        // endpoint — so it is not the one we skip and we do not re-flood.
        (if n > 0 { 1 } else { 0 }, (n - 1).max(0))
    } else {
        (n, 0)
    };

    let snapshot =
        crate::budget::apply_schedule(&d1, now_secs, scheduled, skipped_now).await?;

    if scheduled > 0 {
        let to_attempt: Vec<PushSubscriptionRecord> =
            subscriptions.into_iter().take(scheduled as usize).collect();
        let env = env.clone();
        let msg_clone = msg.clone();
        let day = snapshot.day.clone();
        ctx.wait_until(async move {
            if let Err(e) =
                crate::webpush::send_push_to_topic(&env, &msg_clone, &to_attempt, &day).await
            {
                console_log!("Web Push error: {:?}", e);
            }
        });
    }

    Ok(Published { msg, scheduled, paused, snapshot, icon_ignored })
}

/// POST a JSON event to the topic's Durable Object for WebSocket fan-out.
async fn broadcast(env: &Env, topic: &str, body: &str) -> Result<()> {
    let stub = env.durable_object("TOPIC_ROOM")?.id_from_name(topic)?.get_stub()?;
    let headers = Headers::new();
    headers.set("Content-Type", "application/json")?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(JsValue::from_str(body)));
    stub.fetch_with_request(Request::new_with_init("https://do/broadcast", &init)?)
        .await?;
    Ok(())
}

pub async fn handle(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    // Extract every header value we need up-front so the immutable borrow on
    // `req.headers()` ends before the mutable `req.text()` call below.
    let (mut input, content_length_opt, push_header) = {
        let headers = req.headers();
        let content_type = headers.get("Content-Type")?.unwrap_or_default();
        let encrypted_header = headers
            .get("X-Encrypted")?
            .map(|v| v == "1" || v == "true" || v == "yes")
            .unwrap_or(false);
        let encrypted = encrypted_header || content_type == "application/vnd.pigeon.e2ee+json";
        let priority: u8 = headers
            .get("X-Priority")?
            .or(headers.get("Priority")?)
            .and_then(|p| p.parse().ok())
            .unwrap_or(3)
            .clamp(1, 5);
        let input = PublishInput {
            topic: topic.clone(),
            body: String::new(),
            encrypted,
            title: headers.get("X-Title")?.or(headers.get("Title")?),
            tags: headers.get("X-Tags")?.or(headers.get("Tags")?),
            click: headers.get("X-Click")?.or(headers.get("Click")?),
            image: headers.get("X-Image")?.or(headers.get("Image")?),
            markdown: headers
                .get("X-Markdown")?
                .or(headers.get("Markdown")?)
                .map(|v| v == "1" || v == "true" || v == "yes")
                .unwrap_or(false),
            language: headers.get("X-Language")?.or(headers.get("Language")?),
            icon: headers.get("X-Icon")?.or(headers.get("Icon")?),
            priority,
            push_off: false,
            author: headers.get("X-Author")?.or(headers.get("Author")?),
            reply_to: headers.get("X-Reply-To")?.or(headers.get("Reply-To")?),
            replaces: headers.get("X-Replaces")?,
        };
        let push_header = headers.get("X-Push")?.or(headers.get("Push")?);
        (input, headers.get("Content-Length")?, push_header)
    };

    // X-Push (alias Push) is the publisher's fan-out switch (#61). 0/off/false
    // stores and broadcasts without fanning out; 1/on is the default no-op.
    // Anything else is 400 "push invalid", same shape as "language invalid".
    input.push_off = match push_header.as_deref() {
        None => false,
        Some(v) => match v.trim().to_ascii_lowercase().as_str() {
            "0" | "off" | "false" => true,
            "1" | "on" => false,
            _ => return Response::error("push invalid", 400),
        },
    };

    // Reject bad headers before reading the body, so a 1 MB title can't make
    // us buffer anything. The body-size check below is repeated by validate().
    if let Err(PublishError::Invalid(status, msg)) = validate(&input) {
        return Response::error(msg, status);
    }

    // Reject oversized bodies before reading them — otherwise a 100MB POST
    // is fully buffered into worker memory before the post-read check fires.
    // Clients can lie about / omit Content-Length, so validate() checks again.
    let max_body = if input.encrypted { ENCRYPTED_MAX_BYTES } else { PLAINTEXT_MAX_BYTES };
    if let Some(cl) = content_length_opt {
        if let Ok(n) = cl.parse::<usize>() {
            if n > max_body {
                return Response::error("Payload Too Large", 413);
            }
        }
    }

    input.body = req.text().await?;

    let Published { msg, scheduled, paused, snapshot, icon_ignored } =
        match publish(&ctx.env, &ctx.data, input).await {
            Ok(p) => p,
            Err(PublishError::Invalid(status, m)) => return Response::error(m, status),
            Err(PublishError::Internal(e)) => return Err(e),
        };

    let resp = Response::from_json(&msg)?;
    resp.headers().set("X-Message-Id", &msg.id)?;
    if icon_ignored {
        resp.headers().set("X-Icon-Ignored", "1")?;
    }
    resp.headers().set("X-Push-Attempted", &scheduled.to_string())?;
    resp.headers().set("X-Push-Budget-Day", &snapshot.day)?;
    resp.headers().set("X-Push-Attempted-Today", &snapshot.attempted.to_string())?;
    if paused {
        resp.headers().set("X-Push-Paused", "1")?;
    }
    if let Some(w) = snapshot.warn {
        resp.headers().set("X-Push-Budget-Warn", w)?;
    }
    if scheduled > 0 {
        resp.headers().set(
            "X-Push-Receipts",
            &format!("/{}/push/receipts?id={}", msg.topic, msg.id),
        )?;
        // Engagement is a pointer, not a payload (#66): the rows appear later,
        // when a person acts on the toast. The publish never blocks on it.
        resp.headers().set(
            "X-Push-Engagement",
            &format!("/{}/push/engagement?id={}", msg.topic, msg.id),
        )?;
    }
    Ok(resp)
}

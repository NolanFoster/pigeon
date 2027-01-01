use worker::*;
use worker::wasm_bindgen::JsValue;

use crate::models::{EngagementMessage, Message, PushReceipt, PushSubscriptionRecord};

// Replay bound (ntfy 2.28 parity): never return an unbounded topic. The SQL
// below asks for one extra row (LIMIT 501) so callers can detect truncation
// without a second round-trip.
const REPLAY_MAX: usize = 500;

// Every message SELECT reads the same columns, so MessageRow has one shape.
const MESSAGE_COLUMNS: &str = "id, topic, title, message, priority, tags, click, image, markdown, \
     language, icon, seq, author, reply_to, created_at";

/// Insert a message and return the per-topic `seq` it was given.
///
/// The counter bump and the insert run as one D1 batch, which D1 executes as a
/// single transaction on its single writer. That is what makes `seq` a safe
/// cursor: a message with a higher seq can never become visible before one
/// with a lower seq, so a reader that has seen seq N has seen everything <= N.
/// (Allocating the number in one statement and inserting in another would let
/// two concurrent publishers commit out of order.)
///
/// With `replaces`, the same transaction also performs an edit: it deletes the
/// replaced message and moves what hangs off it to the new id — an agent's
/// claim, the replies threaded under it, and its completion markers (whose
/// body is the task id). See `PublishInput::replaces`.
pub async fn insert_message(db: &D1Database, msg: &Message, replaces: Option<&str>) -> Result<i64> {
    let bump = db
        .prepare(
            "INSERT INTO topic_seq (topic, last_seq) VALUES (?1, 1)
             ON CONFLICT(topic) DO UPDATE SET last_seq = last_seq + 1",
        )
        .bind(&[JsValue::from_str(&msg.topic)])?;
    let insert = db.prepare(
        "INSERT INTO messages (id, topic, title, message, priority, tags, click, image, markdown, language, icon, author, reply_to, created_at, seq, posted_seq)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 (SELECT last_seq FROM topic_seq WHERE topic = ?2),
                 -- An edit under the same author keeps the original's posting
                 -- position (see migration 0010); a new post leaves it NULL.
                 (SELECT COALESCE(posted_seq, seq) FROM messages
                   WHERE topic = ?2 AND id = ?15 AND author IS ?12))
         RETURNING seq",
    );
    let insert = insert.bind(&[
        JsValue::from_str(&msg.id),
        JsValue::from_str(&msg.topic),
        msg.title.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        JsValue::from_str(&msg.message),
        JsValue::from(msg.priority as f64),
        msg.tags.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        msg.click.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        msg.image.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        JsValue::from(if msg.markdown { 1.0 } else { 0.0 }),
        msg.language.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        msg.icon.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        msg.author.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        msg.reply_to.as_deref().map_or(JsValue::NULL, JsValue::from_str),
        JsValue::from(msg.created_at as f64),
        replaces.map_or(JsValue::NULL, JsValue::from_str),
    ])?;
    let mut statements = vec![bump, insert];
    if let Some(old) = replaces {
        let binds = [JsValue::from_str(&msg.topic), JsValue::from_str(old), JsValue::from_str(&msg.id)];
        statements.push(
            db.prepare("DELETE FROM messages WHERE topic = ?1 AND id = ?2").bind(&binds[..2])?,
        );
        statements.push(
            db.prepare("UPDATE task_claims SET task_id = ?3 WHERE topic = ?1 AND task_id = ?2")
                .bind(&binds)?,
        );
        statements.push(
            db.prepare("UPDATE messages SET reply_to = ?3 WHERE topic = ?1 AND reply_to = ?2")
                .bind(&binds)?,
        );
        statements.push(
            db.prepare(&format!(
                "UPDATE messages SET message = ?3
                 WHERE topic = ?1 AND id != ?3 AND {} AND {} AND {} = ?2",
                has_tag("messages", "todo"),
                has_tag("messages", "done"),
                marker_ref("messages"),
            ))
            .bind(&binds)?,
        );
    }
    let results = db.batch(statements).await?;
    #[derive(serde::Deserialize)]
    struct SeqRow {
        seq: i64,
    }
    let seq = results
        .get(1)
        .map(|r| r.results::<SeqRow>())
        .transpose()?
        .and_then(|rows| rows.into_iter().next())
        .map(|r| r.seq)
        .ok_or_else(|| Error::RustError("insert returned no seq".into()))?;
    Ok(seq)
}

/// Filters for `get_messages_by_seq`. `tag` matches one entry of the
/// comma-separated `tags` column exactly; `thread` matches the root message
/// itself and every message whose `reply_to` is that root.
#[derive(Debug, Default, Clone)]
pub struct SeqQuery {
    /// Forward cursor: return messages with `seq > after`. `None` means "the
    /// newest `limit`", still returned in ascending order.
    pub after: Option<i64>,
    pub limit: u32,
    pub tag: Option<String>,
    pub thread: Option<String>,
}

/// Page a topic by `seq`. Returns `(messages ascending by seq, has_more)`.
pub async fn get_messages_by_seq(
    db: &D1Database,
    topic: &str,
    q: &SeqQuery,
) -> Result<(Vec<Message>, bool)> {
    let limit = q.limit.clamp(1, 500) as usize;
    // ?2 tag, ?3 thread: NULL disables the filter. instr() rather than LIKE so
    // a tag containing % or _ is matched literally. Tags are stored normalized
    // (models::normalize_tags, migration 0008), so no per-row trimming.
    let filters = "topic = ?1 AND seq IS NOT NULL
         AND (?2 IS NULL OR instr(',' || COALESCE(tags, '') || ',', ',' || ?2 || ',') > 0)
         AND (?3 IS NULL OR id = ?3 OR reply_to = ?3)";
    let tag = q.tag.as_deref().map_or(JsValue::NULL, JsValue::from_str);
    let thread = q.thread.as_deref().map_or(JsValue::NULL, JsValue::from_str);
    let fetch = JsValue::from((limit + 1) as f64);
    let (sql, binds) = match q.after {
        Some(after) => (
            format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages WHERE {filters} AND seq > ?4
                 ORDER BY seq ASC LIMIT ?5"
            ),
            vec![JsValue::from_str(topic), tag, thread, JsValue::from(after as f64), fetch],
        ),
        None => (
            format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages WHERE {filters}
                 ORDER BY seq DESC LIMIT ?4"
            ),
            vec![JsValue::from_str(topic), tag, thread, fetch],
        ),
    };
    let result = db.prepare(&sql).bind(&binds)?.all().await?;
    let rows: Vec<MessageRow> = result.results()?;
    let has_more = rows.len() > limit;
    let mut messages: Vec<Message> = rows.into_iter().take(limit).map(|r| r.into()).collect();
    if q.after.is_none() {
        messages.reverse();
    }
    Ok((messages, has_more))
}

/// Where `author` last posted on the topic, if they have. A returning agent
/// reads everything after it: what it missed. Edits that kept the author
/// count at the original's position (`posted_seq`), so someone else editing
/// the agent's message doesn't move this past messages it never read.
pub async fn last_seq_by_author(db: &D1Database, topic: &str, author: &str) -> Result<Option<i64>> {
    db.prepare(
        "SELECT MAX(COALESCE(posted_seq, seq)) AS s FROM messages WHERE topic = ?1 AND author = ?2",
    )
        .bind(&[JsValue::from_str(topic), JsValue::from_str(author)])?
        .first::<Option<i64>>(Some("s"))
        .await
        .map(Option::flatten)
}

/// Whether the topic is an encrypted board (migration 0011): it then accepts
/// only encrypted messages and completion markers.
pub async fn topic_is_e2ee(db: &D1Database, topic: &str) -> Result<bool> {
    let v = db
        .prepare("SELECT e2ee FROM topic_settings WHERE topic = ?1")
        .bind(&[JsValue::from_str(topic)])?
        .first::<i64>(Some("e2ee"))
        .await?;
    Ok(v == Some(1))
}

/// Lock the topic to encrypted messages. Idempotent; returns whether this
/// call did the locking.
pub async fn set_topic_e2ee(db: &D1Database, topic: &str, now: i64) -> Result<bool> {
    let was = topic_is_e2ee(db, topic).await?;
    db.prepare(
        "INSERT INTO topic_settings (topic, e2ee, created_at) VALUES (?1, 1, ?2)
         ON CONFLICT(topic) DO UPDATE SET e2ee = 1",
    )
    .bind(&[JsValue::from_str(topic), JsValue::from(now as f64)])?
    .run()
    .await?;
    Ok(!was)
}

/// The highest seq the topic has handed out, or 0 for a topic with no
/// messages. A `wait` that starts from "now" uses this as its cursor.
pub async fn latest_seq(db: &D1Database, topic: &str) -> Result<i64> {
    let stmt = db.prepare("SELECT last_seq FROM topic_seq WHERE topic = ?1");
    let v = stmt
        .bind(&[JsValue::from_str(topic)])?
        .first::<i64>(Some("last_seq"))
        .await?;
    Ok(v.unwrap_or(0))
}

/// Fetch messages for a topic since `since`, bounded to the newest 500 when
/// `since == 0` ("all") or the first 500 after the cursor otherwise.
///
/// Returns `(messages, truncated)` where `truncated` is true when the cap cut
/// the result short. Messages are always in ascending `created_at` order so the
/// existing client can reverse them into a newest-first list unchanged.
///
/// The Durable Object's WebSocket history replay calls this same function, so
/// the WS bootstrap and the JSON poll share the same replay bound.
pub async fn get_messages_since(
    db: &D1Database,
    topic: &str,
    since: i64,
) -> Result<(Vec<Message>, bool)> {
    if since == 0 {
        // "all": newest 500. Query newest-first (insertion order breaks ties in
        // the second-granularity created_at), keep the newest, reverse to
        // ascending for the client.
        let stmt = db.prepare(&format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM messages WHERE topic = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 501"
        ));
        let result = stmt.bind(&[JsValue::from_str(topic)])?.all().await?;
        let rows: Vec<MessageRow> = result.results()?;
        let truncated = rows.len() > REPLAY_MAX;
        let mut messages: Vec<Message> = rows
            .into_iter()
            .take(REPLAY_MAX)
            .map(|r| r.into())
            .collect();
        messages.reverse();
        Ok((messages, truncated))
    } else {
        // Forward from the cursor, stop at the cap so a cursor-holding client
        // never skips.
        let stmt = db.prepare(&format!(
            "SELECT {MESSAGE_COLUMNS}
             FROM messages WHERE topic = ?1 AND created_at > ?2 ORDER BY created_at ASC, rowid ASC LIMIT 501"
        ));
        let result = stmt
            .bind(&[JsValue::from_str(topic), JsValue::from(since as f64)])?
            .all()
            .await?;
        let rows: Vec<MessageRow> = result.results()?;
        let truncated = rows.len() > REPLAY_MAX;
        let messages: Vec<Message> = rows
            .into_iter()
            .take(REPLAY_MAX)
            .map(|r| r.into())
            .collect();
        Ok((messages, truncated))
    }
}

/// How the `since` query parameter selects where a replay/poll starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Since {
    /// The newest 500 messages, ascending (the `since=0` / `all` path).
    All,
    /// A unix-seconds timestamp: everything with `created_at > t`.
    Timestamp(i64),
    /// A message id: everything after that row in `(created_at, rowid)` order.
    MessageId(String),
}

/// Parse the `since` query parameter. `None` when the parameter is absent —
/// the caller decides what "absent" means (the JSON poll treats it as `all`;
/// the WebSocket attaches with no replay). `all` and the historical `0`
/// sentinel are `All`; a value that parses as an integer is a `Timestamp`;
/// anything else is a `MessageId` (the caller resolves it and returns 400
/// `since invalid` when it is unknown).
pub fn parse_since(since: Option<&str>) -> Option<Since> {
    let since = since?;
    if since == "all" || since == "0" {
        return Some(Since::All);
    }
    match since.parse::<i64>() {
        Ok(ts) => Some(Since::Timestamp(ts)),
        Err(_) => Some(Since::MessageId(since.to_string())),
    }
}

/// The `(created_at, rowid)` of the message with `id` on `topic`, if it
/// exists. These are the tiebreak pair that orders a same-second sibling
/// strictly after its cursor row. `None` means the id is unknown on this topic
/// (the caller returns 400 `since invalid`).
pub async fn resolve_cursor(
    db: &D1Database,
    topic: &str,
    id: &str,
) -> Result<Option<(i64, i64)>> {
    #[derive(serde::Deserialize)]
    struct CursorRow {
        created_at: i64,
        rowid: i64,
    }
    let row = db
        .prepare("SELECT created_at, rowid FROM messages WHERE topic = ?1 AND id = ?2 LIMIT 1")
        .bind(&[JsValue::from_str(topic), JsValue::from_str(id)])?
        .first::<CursorRow>(None)
        .await?;
    Ok(row.map(|r| (r.created_at, r.rowid)))
}

/// Messages strictly after the `(created_at, rowid)` cursor on the topic,
/// ascending, capped at 500. The cursor row itself is excluded; a row with the
/// same `created_at` but a higher `rowid` (a same-second sibling) is included.
pub async fn get_messages_after_row(
    db: &D1Database,
    topic: &str,
    created_at: i64,
    rowid: i64,
) -> Result<(Vec<Message>, bool)> {
    let stmt = db.prepare(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
         WHERE topic = ?1 AND (created_at > ?2 OR (created_at = ?2 AND rowid > ?3))
         ORDER BY created_at ASC, rowid ASC LIMIT 501"
    ));
    let result = stmt
        .bind(&[
            JsValue::from_str(topic),
            JsValue::from(created_at as f64),
            JsValue::from(rowid as f64),
        ])?
        .all()
        .await?;
    let rows: Vec<MessageRow> = result.results()?;
    let truncated = rows.len() > REPLAY_MAX;
    let messages: Vec<Message> = rows
        .into_iter()
        .take(REPLAY_MAX)
        .map(|r| r.into())
        .collect();
    Ok((messages, truncated))
}

/// Fetch messages for a topic after the message with `id` (exclusive-by-id,
/// inclusive of same-second siblings with a higher `rowid`). `None` when the
/// id is unknown on the topic — the caller returns 400 `since invalid`.
pub async fn get_messages_since_id(
    db: &D1Database,
    topic: &str,
    id: &str,
) -> Result<Option<(Vec<Message>, bool)>> {
    match resolve_cursor(db, topic, id).await? {
        Some((created_at, rowid)) => {
            get_messages_after_row(db, topic, created_at, rowid).await.map(Some)
        }
        None => Ok(None),
    }
}

// SQL fragment: true when the normalized `tags` column of `alias` contains
// `tag` exactly. `tag` is always a constant from this file, never input.
fn has_tag(alias: &str, tag: &str) -> String {
    format!("instr(',' || COALESCE({alias}.tags, '') || ',', ',{tag},') > 0")
}

// The id a completion marker points at: its body, trimmed of the whitespace
// JavaScript's String.trim() strips (the UI reads markers that way).
fn marker_ref(alias: &str) -> String {
    format!("trim({alias}.message, ' ' || char(9, 10, 13))")
}

/// Drop lapsed claims on a topic. They are already ignored everywhere; this
/// only keeps claims on deleted tasks from accumulating.
pub async fn prune_expired_claims(db: &D1Database, topic: &str, now: i64) -> Result<()> {
    db.prepare("DELETE FROM task_claims WHERE topic = ?1 AND expires_at <= ?2")
        .bind(&[JsValue::from_str(topic), JsValue::from(now as f64)])?
        .run()
        .await?;
    Ok(())
}

/// The active claim on a task, if any: `(claimed_by, expires_at)`.
pub async fn get_active_claim(
    db: &D1Database,
    topic: &str,
    task_id: &str,
    now: i64,
) -> Result<Option<(String, i64)>> {
    #[derive(serde::Deserialize)]
    struct Row {
        claimed_by: String,
        expires_at: i64,
    }
    let row = db
        .prepare(
            "SELECT claimed_by, expires_at FROM task_claims
             WHERE topic = ?1 AND task_id = ?2 AND expires_at > ?3",
        )
        .bind(&[
            JsValue::from_str(topic),
            JsValue::from_str(task_id),
            JsValue::from(now as f64),
        ])?
        .first::<Row>(None)
        .await?;
    Ok(row.map(|r| (r.claimed_by, r.expires_at)))
}

/// Take or renew the claim on a task. One conditional upsert: it writes only
/// when there is no claim, the claim has lapsed, or `who` already holds it
/// (a renewal). Returns false when someone else holds an unexpired claim —
/// the loser of a race sees no row come back.
pub async fn try_claim_task(
    db: &D1Database,
    topic: &str,
    task_id: &str,
    who: &str,
    now: i64,
    expires_at: i64,
) -> Result<bool> {
    let result = db
        .prepare(
            "INSERT INTO task_claims (topic, task_id, claimed_by, claimed_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(topic, task_id) DO UPDATE SET
                 claimed_by = excluded.claimed_by,
                 claimed_at = excluded.claimed_at,
                 expires_at = excluded.expires_at
             WHERE task_claims.expires_at <= excluded.claimed_at
                OR task_claims.claimed_by = excluded.claimed_by
             RETURNING claimed_by",
        )
        .bind(&[
            JsValue::from_str(topic),
            JsValue::from_str(task_id),
            JsValue::from_str(who),
            JsValue::from(now as f64),
            JsValue::from(expires_at as f64),
        ])?
        .all()
        .await?;
    #[derive(serde::Deserialize)]
    struct Row {
        #[allow(dead_code)]
        claimed_by: String,
    }
    Ok(!result.results::<Row>()?.is_empty())
}

/// Drop `who`'s claim on a task. False when `who` did not hold it.
pub async fn release_claim(db: &D1Database, topic: &str, task_id: &str, who: &str) -> Result<bool> {
    let result = db
        .prepare(
            "DELETE FROM task_claims WHERE topic = ?1 AND task_id = ?2 AND claimed_by = ?3
             RETURNING task_id",
        )
        .bind(&[JsValue::from_str(topic), JsValue::from_str(task_id), JsValue::from_str(who)])?
        .all()
        .await?;
    #[derive(serde::Deserialize)]
    struct Row {
        #[allow(dead_code)]
        task_id: String,
    }
    Ok(!result.results::<Row>()?.is_empty())
}

/// Forget any claim on a task (it was completed or deleted).
pub async fn delete_claim(db: &D1Database, topic: &str, task_id: &str) -> Result<()> {
    db.prepare("DELETE FROM task_claims WHERE topic = ?1 AND task_id = ?2")
        .bind(&[JsValue::from_str(topic), JsValue::from_str(task_id)])?
        .run()
        .await?;
    Ok(())
}

pub async fn delete_claims_for_topic(db: &D1Database, topic: &str) -> Result<()> {
    db.prepare("DELETE FROM task_claims WHERE topic = ?1")
        .bind(&[JsValue::from_str(topic)])?
        .run()
        .await?;
    Ok(())
}

/// True when a completion marker for `task_id` exists on the topic.
pub async fn task_is_done(db: &D1Database, topic: &str, task_id: &str) -> Result<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM messages d WHERE d.topic = ?1 AND {} AND {} AND {} = ?2) AS done",
        has_tag("d", "todo"),
        has_tag("d", "done"),
        marker_ref("d"),
    );
    let v = db
        .prepare(&sql)
        .bind(&[JsValue::from_str(topic), JsValue::from_str(task_id)])?
        .first::<i64>(Some("done"))
        .await?;
    Ok(v.unwrap_or(0) != 0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskStatus {
    /// Not done and not under an active claim: free to pick up.
    Open,
    /// Not done, actively claimed.
    Claimed,
    Done,
    All,
}

pub struct Task {
    pub message: Message,
    pub done: bool,
    pub claimed_by: Option<String>,
    pub claim_expires_at: Option<i64>,
    /// Author of the first completion marker; None when a person ticked the
    /// box in the UI (UI markers carry no author).
    pub completed_by: Option<String>,
}

/// The tasks on a topic (messages tagged `todo` that are not themselves
/// completion markers), oldest first, after the `after` seq cursor, filtered
/// by status. Returns `(tasks, has_more)`.
///
/// Markers are aggregated once per call (the `markers` CTE) and probed with
/// IN / an equality lookup, which SQLite serves from an automatic index on the
/// materialized CTE — not a scan of every marker per task.
pub async fn list_tasks(
    db: &D1Database,
    topic: &str,
    status: TaskStatus,
    now: i64,
    after: i64,
    limit: u32,
    tag: Option<&str>,
    claimed_by: Option<&str>,
) -> Result<(Vec<Task>, bool)> {
    let status_filter = match status {
        TaskStatus::Open => "AND done = 0 AND claimed_by IS NULL",
        TaskStatus::Claimed => "AND done = 0 AND claimed_by IS NOT NULL",
        TaskStatus::Done => "AND done = 1",
        TaskStatus::All => "",
    };
    let limit = limit.clamp(1, 500) as usize;
    let sql = format!(
        "WITH markers AS (
             SELECT {dref} AS ref, MIN(d.seq) AS first_seq
             FROM messages d
             WHERE d.topic = ?1 AND {dt} AND {dd}
             GROUP BY ref
         ),
         tasks AS (
             SELECT m.id, m.topic, m.title, m.message, m.priority, m.tags, m.click, m.image,
                    m.markdown, m.language, m.icon, m.seq, m.author, m.reply_to, m.created_at,
                    c.claimed_by, c.expires_at AS claim_expires_at,
                    (m.id IN (SELECT ref FROM markers)) AS done,
                    (SELECT f.author FROM messages f
                      WHERE f.topic = ?1
                        AND f.seq = (SELECT first_seq FROM markers WHERE ref = m.id)) AS completed_by
             FROM messages m
             LEFT JOIN task_claims c
                    ON c.topic = m.topic AND c.task_id = m.id AND c.expires_at > ?2
             WHERE m.topic = ?1 AND m.seq > ?3 AND {mt} AND NOT {md}
               AND (?5 IS NULL OR instr(',' || COALESCE(m.tags, '') || ',', ',' || ?5 || ',') > 0)
               AND (?6 IS NULL OR c.claimed_by = ?6)
         )
         SELECT * FROM tasks WHERE 1 = 1 {status_filter}
         ORDER BY seq ASC LIMIT ?4",
        dref = marker_ref("d"),
        dt = has_tag("d", "todo"),
        dd = has_tag("d", "done"),
        mt = has_tag("m", "todo"),
        md = has_tag("m", "done"),
    );
    let result = db
        .prepare(&sql)
        .bind(&[
            JsValue::from_str(topic),
            JsValue::from(now as f64),
            JsValue::from(after as f64),
            JsValue::from((limit + 1) as f64),
            tag.map_or(JsValue::NULL, JsValue::from_str),
            claimed_by.map_or(JsValue::NULL, JsValue::from_str),
        ])?
        .all()
        .await?;
    let rows: Vec<TaskRow> = result.results()?;
    let has_more = rows.len() > limit;
    Ok((rows.into_iter().take(limit).map(Task::from).collect(), has_more))
}

pub async fn get_message(
    db: &D1Database,
    topic: &str,
    id: &str,
) -> Result<Option<Message>> {
    let stmt = db.prepare(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages WHERE topic = ?1 AND id = ?2 LIMIT 1"
    ));
    let result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from_str(id)])?
        .first::<MessageRow>(None)
        .await?;
    Ok(result.map(|r| r.into()))
}

pub async fn get_push_subscriptions(
    db: &D1Database,
    topic: &str,
) -> Result<Vec<PushSubscriptionRecord>> {
    let stmt = db.prepare(
        "SELECT id, topic, endpoint, p256dh, auth, created_at
         FROM push_subscriptions WHERE topic = ?1",
    );
    let result: D1Result = stmt.bind(&[JsValue::from_str(topic)])?.all().await?;
    result.results()
}

pub async fn count_push_subscriptions(db: &D1Database, topic: &str) -> Result<u32> {
    let stmt = db.prepare("SELECT COUNT(*) as count FROM push_subscriptions WHERE topic = ?1");
    let result = stmt.bind(&[JsValue::from_str(topic)])?.first::<u32>(Some("count")).await?;
    Ok(result.unwrap_or(0))
}

/// Row shape for the existence lookup in #62: whether a (topic, endpoint) row
/// exists and, if so, the `prefix_hash` it was registered under. `prefix_hash`
/// is `None` for grandfathered rows (registered before the column existed) and
/// for rows created while `CF-Connecting-IP` was absent.
#[derive(serde::Deserialize)]
struct PrefixHashRow {
    prefix_hash: Option<String>,
}

/// `Ok(None)` when no such row exists; `Ok(Some(None))` when the row exists but
/// its `prefix_hash` is NULL (grandfathered); `Ok(Some(Some(hash)))` otherwise.
pub async fn get_push_subscription_prefix_hash(
    db: &D1Database,
    topic: &str,
    endpoint: &str,
) -> Result<Option<Option<String>>> {
    let stmt = db.prepare(
        "SELECT prefix_hash FROM push_subscriptions WHERE topic = ?1 AND endpoint = ?2 LIMIT 1",
    );
    let result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from_str(endpoint)])?
        .first::<PrefixHashRow>(None)
        .await?;
    Ok(result.map(|r| r.prefix_hash))
}

/// Number of subscription rows on one topic that carry `prefix_hash`. Only
/// non-NULL hashes count toward the per-network cap (#62); grandfathered NULL
/// rows count toward the topic cap of 1000 and toward no prefix.
pub async fn count_push_subscriptions_by_prefix(
    db: &D1Database,
    topic: &str,
    prefix_hash: &str,
) -> Result<u32> {
    let stmt = db.prepare(
        "SELECT COUNT(*) as count FROM push_subscriptions WHERE topic = ?1 AND prefix_hash = ?2",
    );
    let result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from_str(prefix_hash)])?
        .first::<u32>(Some("count"))
        .await?;
    Ok(result.unwrap_or(0))
}

pub async fn insert_push_subscription(
    db: &D1Database,
    topic: &str,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    created_at: i64,
    prefix_hash: Option<&str>,
) -> Result<()> {
    let stmt = db.prepare(
        "INSERT INTO push_subscriptions (topic, endpoint, p256dh, auth, created_at, prefix_hash)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    );
    stmt.bind(&[
        JsValue::from_str(topic),
        JsValue::from_str(endpoint),
        JsValue::from_str(p256dh),
        JsValue::from_str(auth),
        JsValue::from(created_at as f64),
        prefix_hash.map_or(JsValue::NULL, JsValue::from_str),
    ])?
    .run()
    .await?;
    Ok(())
}

/// Refresh the keys of an endpoint already on the topic (#62). `prefix_hash`
/// is deliberately untouched: a re-POST is a refresh, not a new slot, and it
/// must not move the row between network buckets.
pub async fn update_push_subscription_keys(
    db: &D1Database,
    topic: &str,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    created_at: i64,
) -> Result<()> {
    let stmt = db.prepare(
        "UPDATE push_subscriptions SET p256dh = ?1, auth = ?2, created_at = ?3
         WHERE topic = ?4 AND endpoint = ?5",
    );
    stmt.bind(&[
        JsValue::from_str(p256dh),
        JsValue::from_str(auth),
        JsValue::from(created_at as f64),
        JsValue::from_str(topic),
        JsValue::from_str(endpoint),
    ])?
    .run()
    .await?;
    Ok(())
}

pub async fn delete_messages(db: &D1Database, topic: &str) -> Result<()> {
    let stmt = db.prepare("DELETE FROM messages WHERE topic = ?1");
    stmt.bind(&[JsValue::from_str(topic)])?.run().await?;
    Ok(())
}

pub async fn delete_message(db: &D1Database, topic: &str, id: &str) -> Result<()> {
    let stmt = db.prepare("DELETE FROM messages WHERE topic = ?1 AND id = ?2");
    stmt.bind(&[JsValue::from_str(topic), JsValue::from_str(id)])?
        .run()
        .await?;
    Ok(())
}

pub async fn delete_push_subscription(
    db: &D1Database,
    topic: &str,
    endpoint: &str,
) -> Result<()> {
    let stmt = db.prepare(
        "DELETE FROM push_subscriptions WHERE topic = ?1 AND endpoint = ?2",
    );
    stmt.bind(&[JsValue::from_str(topic), JsValue::from_str(endpoint)])?
        .run()
        .await?;
    Ok(())
}

/// Removes a push endpoint from every topic it was ever registered against.
/// A client that wants push off can only enumerate the topics it still knows
/// about — topics dropped earlier (or on another install of the same browser
/// profile) would keep pushing forever. Deleting by endpoint alone makes
/// "disable push" a single, complete operation.
pub async fn delete_push_subscriptions_by_endpoint(
    db: &D1Database,
    endpoint: &str,
) -> Result<()> {
    let stmt = db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?1");
    stmt.bind(&[JsValue::from_str(endpoint)])?.run().await?;
    Ok(())
}

/// The stored `auth` secret of the (topic, endpoint) subscription, if one
/// exists (#77 possession). Only the browser that registered the subscription
/// knows this secret, so a match proves the caller is that browser — not
/// merely someone who knows the topic and guessed an endpoint URL.
pub async fn get_push_subscription_auth(
    db: &D1Database,
    topic: &str,
    endpoint: &str,
) -> Result<Option<String>> {
    #[derive(serde::Deserialize)]
    struct AuthRow {
        auth: String,
    }
    let stmt = db.prepare(
        "SELECT auth FROM push_subscriptions WHERE topic = ?1 AND endpoint = ?2 LIMIT 1",
    );
    let result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from_str(endpoint)])?
        .first::<AuthRow>(None)
        .await?;
    Ok(result.map(|r| r.auth))
}

/// One pending snooze row (#105). `endpoint_hash` is sha256(endpoint); the raw
/// credential never reaches D1 and no API returns it.
#[derive(serde::Deserialize)]
pub struct SnoozeRow {
    pub endpoint_hash: String,
    pub message_id: String,
    #[allow(dead_code)] // carried for ordering/debug; wake-up groups by message_id
    pub until: i64,
}

/// Insert or replace the pending snooze for (topic, endpoint, message). One
/// pending snooze per (subscription, message): a second POST replaces `until`
/// rather than scheduling a second wake-up.
pub async fn upsert_push_snooze(
    db: &D1Database,
    topic: &str,
    endpoint_hash: &str,
    message_id: &str,
    until: i64,
) -> Result<()> {
    let now = (Date::now().as_millis() / 1000) as i64;
    let stmt = db.prepare(
        "INSERT INTO push_snooze (topic, endpoint_hash, message_id, until, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(topic, endpoint_hash, message_id) DO UPDATE SET until = excluded.until",
    );
    stmt.bind(&[
        JsValue::from_str(topic),
        JsValue::from_str(endpoint_hash),
        JsValue::from_str(message_id),
        JsValue::from(until as f64),
        JsValue::from(now as f64),
    ])?
    .run()
    .await?;
    Ok(())
}

/// Snooze rows whose `until` has arrived (or passed) for one topic, oldest
/// first. The Durable Object room wakes on the earliest one and re-arms for the
/// next.
pub async fn get_due_snoozes(
    db: &D1Database,
    topic: &str,
    now: i64,
) -> Result<Vec<SnoozeRow>> {
    let stmt = db.prepare(
        "SELECT endpoint_hash, message_id, until FROM push_snooze
         WHERE topic = ?1 AND until <= ?2 ORDER BY until ASC",
    );
    let result: D1Result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from(now as f64)])?
        .all()
        .await?;
    result.results()
}

/// The earliest pending `until` on a topic, or None when nothing is snoozed.
/// The alarm is armed at this instant; a wake-up re-arms at the next one.
pub async fn earliest_snooze_until(db: &D1Database, topic: &str) -> Result<Option<i64>> {
    let stmt = db.prepare(
        "SELECT MIN(until) as until FROM push_snooze WHERE topic = ?1",
    );
    let result = stmt
        .bind(&[JsValue::from_str(topic)])?
        .first::<i64>(Some("until"))
        .await?;
    Ok(result)
}

/// Remove one snooze row after its wake-up was delivered (or its message or
/// subscription disappeared).
pub async fn delete_push_snooze(
    db: &D1Database,
    topic: &str,
    endpoint_hash: &str,
    message_id: &str,
) -> Result<()> {
    let stmt = db.prepare(
        "DELETE FROM push_snooze WHERE topic = ?1 AND endpoint_hash = ?2 AND message_id = ?3",
    );
    stmt.bind(&[
        JsValue::from_str(topic),
        JsValue::from_str(endpoint_hash),
        JsValue::from_str(message_id),
    ])?
    .run()
    .await?;
    Ok(())
}

/// Record one delivery attempt. The endpoint is stored only as a sha256 hash —
/// never the URL itself. One attempt is one row until #55's deferred retry
/// lands; that retry will upsert on (message_id, endpoint_hash) instead of
/// inserting a second row.
pub async fn insert_push_receipt(
    db: &D1Database,
    message_id: &str,
    topic: &str,
    endpoint_hash: &str,
    status: &str,
    http_status: Option<i64>,
    created_at: i64,
) -> Result<()> {
    let stmt = db.prepare(
        "INSERT INTO push_receipts (message_id, topic, endpoint_hash, status, http_status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    );
    stmt.bind(&[
        JsValue::from_str(message_id),
        JsValue::from_str(topic),
        JsValue::from_str(endpoint_hash),
        JsValue::from_str(status),
        http_status.map_or(JsValue::NULL, JsValue::from),
        JsValue::from(created_at as f64),
    ])?
    .run()
    .await?;
    Ok(())
}

/// Read receipts for a topic since a cursor, optionally filtered to one message
/// id. Newest last (ascending), capped at the newest 500 rows. Only the public
/// fields are selected — the endpoint hash never leaves the table.
pub async fn get_push_receipts(
    db: &D1Database,
    topic: &str,
    since: i64,
    message_id: Option<&str>,
) -> Result<Vec<PushReceipt>> {
    // LIMIT is inlined (a compile-time constant) rather than bound — keeps the
    // query's bind count unambiguous across the two shapes.
    let query = if message_id.is_some() {
        "SELECT message_id, topic, status, http_status, created_at
         FROM push_receipts
         WHERE topic = ?1 AND created_at >= ?2 AND message_id = ?3
         ORDER BY created_at DESC, id DESC LIMIT 500"
    } else {
        "SELECT message_id, topic, status, http_status, created_at
         FROM push_receipts
         WHERE topic = ?1 AND created_at >= ?2
         ORDER BY created_at DESC, id DESC LIMIT 500"
    };

    let mut binds: Vec<JsValue> = vec![
        JsValue::from_str(topic),
        JsValue::from(since as f64),
    ];
    if let Some(mid) = message_id {
        binds.push(JsValue::from_str(mid));
    }

    let stmt = db.prepare(query).bind(&binds)?;
    let result = stmt.all().await?;
    let rows: Vec<PushReceiptRow> = result.results()?;

    // DESC query keeps the newest; reverse so the JSON array is newest-last.
    let mut receipts: Vec<PushReceipt> = rows.into_iter().map(|r| r.into()).collect();
    receipts.reverse();
    Ok(receipts)
}

/// Opportunistic retention: receipts older than 24 hours are deleted at the
/// start of a publish to their topic. The `id IN (SELECT … LIMIT 200)` cap keeps
/// a long-neglected topic from turning one publish into a table scan. No cron,
/// no Queue — this rides the publish that already touches the table.
pub async fn prune_old_push_receipts(db: &D1Database, topic: &str, cutoff: i64) -> Result<()> {
    let stmt = db.prepare(
        "DELETE FROM push_receipts
         WHERE id IN (
             SELECT id FROM push_receipts WHERE topic = ?1 AND created_at < ?2 LIMIT 200
         )",
    );
    stmt.bind(&[JsValue::from_str(topic), JsValue::from(cutoff as f64)])?
        .run()
        .await?;
    Ok(())
}

/// Record one engagement event (#66). One row per (message_id, endpoint_hash):
/// the UNIQUE key collapses every report from one device on one message, and
/// the upsert keeps `opened` winning over a later `dismissed` — a click can be
/// followed by a close on some engines, and a dismiss must not downgrade an
/// open. `created_at` is set once on insert and not touched by the update.
pub async fn insert_engagement(
    db: &D1Database,
    message_id: &str,
    topic: &str,
    endpoint_hash: &str,
    event: &str,
    now: i64,
) -> Result<()> {
    let stmt = db.prepare(
        "INSERT INTO push_engagement (message_id, topic, endpoint_hash, event, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(message_id, endpoint_hash) DO UPDATE SET
           event = CASE
             WHEN excluded.event = 'opened' OR push_engagement.event = 'opened' THEN 'opened'
             ELSE 'dismissed'
           END,
           updated_at = ?5",
    );
    stmt.bind(&[
        JsValue::from_str(message_id),
        JsValue::from_str(topic),
        JsValue::from_str(endpoint_hash),
        JsValue::from_str(event),
        JsValue::from(now as f64),
    ])?
    .run()
    .await?;
    Ok(())
}

/// Number of engagement rows written for the topic in the last 60 seconds. The
/// POST rate cap (#66): a flood of engagement reports must not turn D1 into a
/// log sink. 30 inserts/minute/topic is the ceiling.
pub async fn count_engagement_since(db: &D1Database, topic: &str, since: i64) -> Result<u32> {
    let stmt = db.prepare(
        "SELECT COUNT(*) as count FROM push_engagement WHERE topic = ?1 AND created_at >= ?2",
    );
    let result = stmt
        .bind(&[JsValue::from_str(topic), JsValue::from(since as f64)])?
        .first::<u32>(Some("count"))
        .await?;
    Ok(result.unwrap_or(0))
}

/// Aggregate engagement for a topic since a cursor, optionally one message id.
///
/// The message set is the union of messages with an engagement row in the
/// window and messages with an accepted delivery receipt in the window — a
/// declarative toast (Safari / Firefox declarative push) never runs the worker,
/// so it produces no engagement row and must still surface as
/// `pending == attempted`. `opened`/`dismissed`/`attempted` are cumulative for
/// each message (the retention window is 24h, so "cumulative" is bounded);
/// `attempted` is NULL (omitted from the response) when #56 wrote no accepted
/// receipt for the message.
pub async fn get_push_engagement(
    db: &D1Database,
    topic: &str,
    since: i64,
    message_id: Option<&str>,
) -> Result<Vec<EngagementMessage>> {
    let query = r#"
WITH ids AS (
    SELECT message_id, MAX(created_at) AS latest
    FROM (
        SELECT message_id, created_at FROM push_engagement
         WHERE topic = ?1 AND created_at >= ?2
        UNION ALL
        SELECT message_id, created_at FROM push_receipts
         WHERE topic = ?1 AND created_at >= ?2 AND status = 'accepted'
    )
    GROUP BY message_id
),
eng AS (
    SELECT message_id,
           SUM(CASE WHEN event = 'opened' THEN 1 ELSE 0 END) AS opened,
           SUM(CASE WHEN event = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
    FROM push_engagement WHERE topic = ?1 GROUP BY message_id
),
rec AS (
    SELECT message_id, COUNT(*) AS accepted
    FROM push_receipts WHERE topic = ?1 AND status = 'accepted' GROUP BY message_id
)
SELECT ids.message_id,
       COALESCE(eng.opened, 0) AS opened,
       COALESCE(eng.dismissed, 0) AS dismissed,
       rec.accepted AS attempted
FROM ids
LEFT JOIN eng ON eng.message_id = ids.message_id
LEFT JOIN rec ON rec.message_id = ids.message_id
WHERE (?3 IS NULL OR ids.message_id = ?3)
ORDER BY ids.latest ASC
LIMIT 500
"#;

    let stmt = db.prepare(query);
    let binds: Vec<JsValue> = vec![
        JsValue::from_str(topic),
        JsValue::from(since as f64),
        message_id.map_or(JsValue::NULL, JsValue::from_str),
    ];
    let result = stmt.bind(&binds)?.all().await?;
    let rows: Vec<EngagementRow> = result.results()?;
    Ok(rows.into_iter().map(|r| r.into()).collect())
}

/// Opportunistic retention for engagement rows (#66): delete rows older than
/// 24 hours at the start of a publish to their topic. Same `LIMIT 200` shape
/// as receipts — a long-neglected topic cannot turn one publish into a scan.
pub async fn prune_old_push_engagement(db: &D1Database, topic: &str, cutoff: i64) -> Result<()> {
    let stmt = db.prepare(
        "DELETE FROM push_engagement
         WHERE id IN (
             SELECT id FROM push_engagement WHERE topic = ?1 AND created_at < ?2 LIMIT 200
         )",
    );
    stmt.bind(&[JsValue::from_str(topic), JsValue::from(cutoff as f64)])?
        .run()
        .await?;
    Ok(())
}

/// One row of the origin push budget (#61). `burst` is a JSON object
/// `{"head": <unix second>, "buckets": [60 ints]}` (see `budget::Burst`).
#[derive(Debug, Clone, serde::Deserialize)]
pub struct PushBudgetRow {
    pub attempted: i64,
    pub skipped: i64,
    pub throttled: i64,
    pub paused_until: Option<i64>,
    pub burst: Option<String>,
}

pub async fn get_push_budget(db: &D1Database, day: &str) -> Result<Option<PushBudgetRow>> {
    let stmt = db.prepare(
        "SELECT attempted, skipped, throttled, paused_until, burst
         FROM push_budget WHERE day = ?1 LIMIT 1",
    );
    let result = stmt
        .bind(&[JsValue::from_str(day)])?
        .first::<PushBudgetRow>(None)
        .await?;
    Ok(result)
}

/// Create today's row if it does not exist. `day` is a "YYYY-MM-DD" UTC date.
pub async fn ensure_push_budget(db: &D1Database, day: &str) -> Result<()> {
    let stmt = db.prepare(
        "INSERT OR IGNORE INTO push_budget (day, attempted, skipped, throttled, paused_until, burst)
         VALUES (?1, 0, 0, 0, NULL, NULL)",
    );
    stmt.bind(&[JsValue::from_str(day)])?.run().await?;
    Ok(())
}

/// Overwrite the optimistic attempt count and burst ring for the day.
pub async fn set_push_budget_attempted_and_burst(
    db: &D1Database,
    day: &str,
    attempted: i64,
    burst: &str,
) -> Result<()> {
    let stmt = db.prepare("UPDATE push_budget SET attempted = ?1, burst = ?2 WHERE day = ?3");
    stmt.bind(&[
        JsValue::from(attempted as f64),
        JsValue::from_str(burst),
        JsValue::from_str(day),
    ])?
    .run()
    .await?;
    Ok(())
}

pub async fn add_push_budget_skipped(db: &D1Database, day: &str, n: i64) -> Result<()> {
    let stmt = db.prepare("UPDATE push_budget SET skipped = skipped + ?1 WHERE day = ?2");
    stmt.bind(&[JsValue::from(n as f64), JsValue::from_str(day)])?
        .run()
        .await?;
    Ok(())
}

pub async fn add_push_budget_throttled(db: &D1Database, day: &str, n: i64) -> Result<()> {
    let stmt = db.prepare("UPDATE push_budget SET throttled = throttled + ?1 WHERE day = ?2");
    stmt.bind(&[JsValue::from(n as f64), JsValue::from_str(day)])?
        .run()
        .await?;
    Ok(())
}

/// Reconcile the optimistic fan-out add: these endpoints were not posted, so
/// they move from `attempted` to `skipped`. `attempted` is floored at 0 —
/// over-counting is the safe direction, never let a reconcile underflow it.
pub async fn reconcile_push_budget_skip(db: &D1Database, day: &str, n: i64) -> Result<()> {
    let stmt = db.prepare(
        "UPDATE push_budget SET attempted = MAX(0, attempted - ?1), skipped = skipped + ?1 WHERE day = ?2",
    );
    stmt.bind(&[JsValue::from(n as f64), JsValue::from_str(day)])?
        .run()
        .await?;
    Ok(())
}

/// Raise `paused_until` to `paused_until` only if it is unset or currently
/// earlier (a second 429 must not shorten an existing pause).
pub async fn raise_push_budget_pause(db: &D1Database, day: &str, paused_until: i64) -> Result<()> {
    let stmt = db.prepare(
        "UPDATE push_budget SET paused_until = ?1
         WHERE day = ?2 AND (paused_until IS NULL OR paused_until < ?1)",
    );
    stmt.bind(&[JsValue::from(paused_until as f64), JsValue::from_str(day)])?
        .run()
        .await?;
    Ok(())
}

/// Delete budget rows older than the retention window. `cutoff_day` is a
/// "YYYY-MM-DD" string; lexicographic order is chronological order, so a plain
/// `<` comparison is correct.
pub async fn prune_old_push_budget(db: &D1Database, cutoff_day: &str) -> Result<()> {
    let stmt = db.prepare("DELETE FROM push_budget WHERE day < ?1");
    stmt.bind(&[JsValue::from_str(cutoff_day)])?.run().await?;
    Ok(())
}

/// Internal row type for D1 deserialization
#[derive(serde::Deserialize)]
struct MessageRow {
    id: String,
    topic: String,
    title: Option<String>,
    message: String,
    priority: u8,
    tags: Option<String>,
    click: Option<String>,
    image: Option<String>,
    markdown: i32,
    language: Option<String>,
    icon: Option<String>,
    seq: Option<i64>,
    author: Option<String>,
    reply_to: Option<String>,
    created_at: i64,
}

impl From<MessageRow> for Message {
    fn from(row: MessageRow) -> Self {
        Message {
            id: row.id,
            topic: row.topic,
            title: row.title,
            message: row.message,
            priority: row.priority,
            tags: row.tags,
            click: row.click,
            image: row.image,
            markdown: row.markdown != 0,
            // No persisted column; the client detects encryption by inspecting
            // the envelope shape of `message`.
            encrypted: false,
            language: row.language,
            icon: row.icon,
            seq: row.seq,
            author: row.author,
            reply_to: row.reply_to,
            created_at: row.created_at,
        }
    }
}

#[derive(serde::Deserialize)]
struct TaskRow {
    id: String,
    topic: String,
    title: Option<String>,
    message: String,
    priority: u8,
    tags: Option<String>,
    click: Option<String>,
    image: Option<String>,
    markdown: i32,
    language: Option<String>,
    icon: Option<String>,
    seq: Option<i64>,
    author: Option<String>,
    reply_to: Option<String>,
    created_at: i64,
    claimed_by: Option<String>,
    claim_expires_at: Option<i64>,
    done: i64,
    completed_by: Option<String>,
}

impl From<TaskRow> for Task {
    fn from(r: TaskRow) -> Self {
        let message = MessageRow {
            id: r.id,
            topic: r.topic,
            title: r.title,
            message: r.message,
            priority: r.priority,
            tags: r.tags,
            click: r.click,
            image: r.image,
            markdown: r.markdown,
            language: r.language,
            icon: r.icon,
            seq: r.seq,
            author: r.author,
            reply_to: r.reply_to,
            created_at: r.created_at,
        }
        .into();
        Task {
            message,
            done: r.done != 0,
            claimed_by: r.claimed_by,
            claim_expires_at: r.claim_expires_at,
            completed_by: r.completed_by,
        }
    }
}

/// Internal row type for receipt deserialization (the public shape omits the
/// endpoint hash, which is never selected on the read path).
#[derive(serde::Deserialize)]
struct PushReceiptRow {
    message_id: String,
    topic: String,
    status: String,
    http_status: Option<i64>,
    created_at: i64,
}

impl From<PushReceiptRow> for PushReceipt {
    fn from(row: PushReceiptRow) -> Self {
        PushReceipt {
            message_id: row.message_id,
            topic: row.topic,
            status: row.status,
            http_status: row.http_status,
            created_at: row.created_at,
        }
    }
}

/// Internal row type for the engagement aggregate. `attempted` is the count of
/// accepted delivery receipts for the message, or NULL when none exists.
#[derive(serde::Deserialize)]
struct EngagementRow {
    message_id: String,
    opened: i64,
    dismissed: i64,
    attempted: Option<i64>,
}

impl From<EngagementRow> for EngagementMessage {
    fn from(row: EngagementRow) -> Self {
        let pending = row
            .attempted
            .map(|a| (a - row.opened - row.dismissed).max(0));
        EngagementMessage {
            id: row.message_id,
            opened: row.opened,
            dismissed: row.dismissed,
            attempted: row.attempted,
            pending,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The engagement aggregate maps a D1 row to the public response shape:
    // `pending` is attempted − opened − dismissed, floored at 0, and both
    // `attempted` and `pending` are absent when no accepted receipt exists.
    fn row(message_id: &str, opened: i64, dismissed: i64, attempted: Option<i64>) -> EngagementMessage {
        EngagementRow {
            message_id: message_id.to_string(),
            opened,
            dismissed,
            attempted,
        }
        .into()
    }

    #[test]
    fn engagement_pending_is_attempted_minus_actions_floored_at_zero() {
        let m = row("a", 2, 5, Some(9));
        assert_eq!(m.opened, 2);
        assert_eq!(m.dismissed, 5);
        assert_eq!(m.attempted, Some(9));
        assert_eq!(m.pending, Some(2));

        // More actions than attempts (opened can exceed a raced receipt) floors at 0.
        let m = row("b", 6, 4, Some(8));
        assert_eq!(m.pending, Some(0));
    }

    #[test]
    fn engagement_omits_attempted_and_pending_without_a_receipt() {
        let m = row("c", 1, 1, None);
        assert_eq!(m.opened, 1);
        assert_eq!(m.dismissed, 1);
        assert_eq!(m.attempted, None);
        assert_eq!(m.pending, None);

        // Serialization drops the two Option fields (the public API must not
        // invent a zero that reads as "nobody was subscribed").
        let json = serde_json::to_value(&m).unwrap();
        assert!(json.get("attempted").is_none());
        assert!(json.get("pending").is_none());
        assert_eq!(json["opened"], 1);
        assert_eq!(json["dismissed"], 1);
    }
}

-- Agent message board (MCP). Additive, plus a one-time backfill.
--
--  1. messages.seq — a per-topic sequence number, strictly increasing in the
--     order messages become visible. `created_at` has one-second granularity,
--     so `created_at > ?` loses a message posted in the same second as a read;
--     agents post that fast. Never reused: it comes from topic_seq, not
--     MAX(seq), so deleting the newest message (the UI's edit flow) does not
--     hand its number to the next one.
--  2. messages.author — a self-declared display name (X-Author / MCP
--     `author`). A label, not an identity: knowing the topic is still the only
--     credential.
--  3. messages.reply_to — the id of the message this one answers (threads).

ALTER TABLE messages ADD COLUMN seq INTEGER;
ALTER TABLE messages ADD COLUMN author TEXT;
ALTER TABLE messages ADD COLUMN reply_to TEXT;

CREATE TABLE topic_seq (
    topic TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL
);

-- Number the existing rows in the order the poll already returns them.
UPDATE messages
SET seq = numbered.rn
FROM (
    SELECT rowid AS r,
           ROW_NUMBER() OVER (PARTITION BY topic ORDER BY created_at, rowid) AS rn
    FROM messages
) AS numbered
WHERE messages.rowid = numbered.r;

INSERT INTO topic_seq (topic, last_seq)
SELECT topic, MAX(seq) FROM messages GROUP BY topic;

CREATE INDEX idx_messages_topic_seq ON messages(topic, seq);

-- Tags are now stored normalized (each tag trimmed, joined by a bare comma;
-- models::normalize_tags) so SQL can match `',' || tags || ','` exactly, the
-- way the web UI splits and trims. Normalize existing rows the same way, for
-- up to three spaces either side of a comma.
UPDATE messages
SET tags = TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(tags,
        ' ,', ','), ', ', ','), ' ,', ','), ', ', ','), ' ,', ','), ', ', ','))
WHERE tags IS NOT NULL;

-- 4. task_claims — who is working on a `todo` message. A task is a message
--    tagged `todo`; it is complete when a `todo,done` marker whose body is its
--    id exists (the convention the web UI already writes and reads). A claim is
--    a lease: it lapses at expires_at so a crashed agent does not hold a task
--    forever, and the holder renews it by claiming again. One row per task;
--    the claim itself is a single conditional upsert, so two agents racing for
--    the same task cannot both win. claimed_by is the self-declared author
--    name: coordination, not access control.
CREATE TABLE task_claims (
    topic TEXT NOT NULL,
    task_id TEXT NOT NULL,
    claimed_by TEXT NOT NULL,
    claimed_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (topic, task_id)
);

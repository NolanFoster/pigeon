-- #66 engagement proof. Additive, no data migration.
--
-- One row per (message, device), where "device" is the sha256 of the push
-- endpoint the service worker reports. The endpoint is a capability credential,
-- so only its hash is stored and no API returns it (same rule as receipts).
-- `event` is `opened` (notificationclick) or `dismissed` (notificationclose);
-- the UNIQUE key collapses every report from one device on one message to a
-- single row, and the upsert keeps `opened` winning over a later `dismissed`.
-- Rows older than 24 hours are pruned opportunistically on the next publish to
-- the topic (see db::prune_old_push_engagement), so this is not an archive.

CREATE TABLE push_engagement (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    endpoint_hash TEXT NOT NULL,
    event TEXT NOT NULL,          -- opened | dismissed
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (message_id, endpoint_hash)
);

CREATE INDEX idx_push_engagement_topic_created
    ON push_engagement(topic, created_at);

-- #105 shade snooze. One pending snooze per (topic, subscription, message).
--
-- `endpoint_hash` is sha256(endpoint) so a raw credential never reaches D1
-- (same rule as receipts #56 and engagement #66). No API returns it.
-- `until` is unix seconds; the topic's Durable Object room arms a single alarm
-- at the earliest `until`, and when it fires it re-sends the *stored* message
-- to exactly the subscriptions whose row is due, then re-arms. The wake-up
-- carries no plaintext of its own: for an encrypted message it reuses the
-- ciphertext envelope and the service worker decrypts as on any fan-out.

CREATE TABLE push_snooze (
    topic TEXT NOT NULL,
    endpoint_hash TEXT NOT NULL,
    message_id TEXT NOT NULL,
    until INTEGER NOT NULL,        -- unix seconds
    created_at INTEGER NOT NULL,
    PRIMARY KEY (topic, endpoint_hash, message_id)
);

CREATE INDEX idx_push_snooze_topic_until ON push_snooze(topic, until);

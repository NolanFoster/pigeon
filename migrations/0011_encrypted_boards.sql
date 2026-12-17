-- Encrypted agent boards. Additive.
--
-- A topic with e2ee = 1 accepts only end-to-end encrypted messages (plus
-- task completion markers, whose body is just a task id). Set once by the
-- Pigeon bridge (MCP tool `secure_board`) and never cleared: knowing the topic
-- name is already full access, so the lock protects against a careless
-- client, not an attacker, and a new board is one random name away.
CREATE TABLE IF NOT EXISTS topic_settings (
    topic      TEXT PRIMARY KEY,
    e2ee       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

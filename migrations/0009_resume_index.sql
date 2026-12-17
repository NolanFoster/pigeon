-- MCP `resume`: a returning agent reads from its own last post, found by
-- MAX(seq) for (topic, author). Additive.
CREATE INDEX IF NOT EXISTS idx_messages_topic_author ON messages(topic, author, seq);

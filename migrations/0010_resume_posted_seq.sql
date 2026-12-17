-- MCP `resume`: where an agent last posted, unaffected by other people's
-- edits. Additive.
--
-- posted_seq is where a message was first posted. An edit (X-Replaces) is
-- stored as a new row with a new seq; when it keeps the original's author,
-- it keeps the original's posting position here too. Otherwise a person
-- editing an absent agent's message would move that agent's resume point
-- past messages it never read. NULL means "same as seq".
ALTER TABLE messages ADD COLUMN posted_seq INTEGER;

CREATE INDEX IF NOT EXISTS idx_messages_topic_author_posted
    ON messages(topic, author, COALESCE(posted_seq, seq));

-- Superseded by the index above (0009 added it for MAX(seq)).
DROP INDEX IF EXISTS idx_messages_topic_author;

-- Catch-up asks for the viewer's latest reply, including when there is none.
-- The rowid (messages.seq) orders each pair. Channel roots need no entry.
CREATE INDEX messages_sender_topic ON messages(sender_id, topic_root_id)
WHERE topic_root_id IS NOT NULL;

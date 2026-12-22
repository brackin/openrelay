/* Named channels are groups. Keep only the create receipt when deleted so that
   a retry cannot recreate a channel. A live name is unique in the workspace. */
CREATE TABLE custom_channels (
  thread_id TEXT PRIMARY KEY,
  name_key TEXT UNIQUE,
  creation_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL
);
CREATE TABLE channel_revision (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL
);
/* A browser compares a single number. Deletion and rename advance it even
   if the affected thread was not the most recent one. */
INSERT INTO channel_revision SELECT 1, COALESCE(MAX(rowid),0) FROM threads;
CREATE TRIGGER conversation_created AFTER INSERT ON threads BEGIN
  UPDATE channel_revision SET revision=MAX(revision+1,NEW.rowid);
END;
CREATE TRIGGER conversation_renamed AFTER UPDATE OF title ON threads
WHEN NEW.title<>OLD.title BEGIN
  UPDATE channel_revision SET revision=revision+1;
END;
CREATE TRIGGER conversation_deleted AFTER DELETE ON threads BEGIN
  UPDATE channel_revision SET revision=revision+1;
END;

/* History stays immutable except during an owner deletion. The channel loses
   its name in the same transaction that removes the entire conversation. */
DROP TRIGGER reaction_events_immutable_delete;
CREATE TRIGGER reaction_events_immutable_delete BEFORE DELETE ON reaction_events
WHEN NOT EXISTS (SELECT 1 FROM messages m JOIN custom_channels c ON c.thread_id=m.thread_id
                 WHERE m.seq=OLD.message_seq AND c.name_key IS NULL)
BEGIN SELECT RAISE(ABORT, 'reaction_events_immutable'); END;
DROP TRIGGER message_edits_immutable_delete;
CREATE TRIGGER message_edits_immutable_delete BEFORE DELETE ON message_edits
WHEN NOT EXISTS (SELECT 1 FROM messages m JOIN custom_channels c ON c.thread_id=m.thread_id
                 WHERE m.id=OLD.message_id AND c.name_key IS NULL)
BEGIN SELECT RAISE(ABORT, 'message_edits_immutable'); END;

/* Each deleted message checks referencing rows, including old reply links. */
CREATE INDEX messages_replies ON messages(reply_to) WHERE reply_to IS NOT NULL;
CREATE INDEX coordination_message ON coordination_notifications(message_id);
CREATE INDEX topic_answer_message ON topic_answer_history(message_id) WHERE message_id IS NOT NULL;

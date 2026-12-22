/* A sender may edit their own text message. edited_at is when its content last changed, or null
   while it reads as sent. message_edits keeps every earlier content with the time it was
   replaced, so the original is never lost; its rows never change, and its AUTOINCREMENT id only
   grows, so it serves as the browsers' change cursor for edits. */
ALTER TABLE messages ADD COLUMN edited_at TEXT;
CREATE TABLE message_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES messages(id),
  previous_content TEXT NOT NULL,
  edited_at TEXT NOT NULL
);
CREATE INDEX message_edits_message ON message_edits(message_id, id);
CREATE TRIGGER message_edits_immutable_update BEFORE UPDATE ON message_edits BEGIN
  SELECT RAISE(ABORT, 'message_edits_immutable');
END;
CREATE TRIGGER message_edits_immutable_delete BEFORE DELETE ON message_edits BEGIN
  SELECT RAISE(ABORT, 'message_edits_immutable');
END;

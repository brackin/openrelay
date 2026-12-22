/* Reactions are message metadata, independent of content reads and deliveries. */
CREATE TABLE message_reactions (
  message_seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_seq, principal_id, emoji)
) WITHOUT ROWID;

/* Append-only changes provide a cursor for quiet author catch-up and browser
   refreshes. Removing the last reaction still advances the cursor. */
CREATE TABLE reaction_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_seq INTEGER NOT NULL REFERENCES messages(seq),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  emoji TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('added','removed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX reaction_events_message ON reaction_events(message_seq,seq);
CREATE TRIGGER reaction_events_immutable_update BEFORE UPDATE ON reaction_events BEGIN
  SELECT RAISE(ABORT, 'reaction_events_immutable');
END;
CREATE TRIGGER reaction_events_immutable_delete BEFORE DELETE ON reaction_events BEGIN
  SELECT RAISE(ABORT, 'reaction_events_immutable');
END;
CREATE TRIGGER message_reactions_added AFTER INSERT ON message_reactions BEGIN
  INSERT INTO reaction_events(message_seq,principal_id,emoji,action)
    VALUES (NEW.message_seq,NEW.principal_id,NEW.emoji,'added');
END;
CREATE TRIGGER message_reactions_removed AFTER DELETE ON message_reactions BEGIN
  INSERT INTO reaction_events(message_seq,principal_id,emoji,action)
    VALUES (OLD.message_seq,OLD.principal_id,OLD.emoji,'removed');
END;

/* Bound metadata per message atomically; retries of an existing reaction still
   succeed without changing either its timestamp or the revision. */
CREATE TRIGGER message_reactions_limit BEFORE INSERT ON message_reactions
WHEN NOT EXISTS (SELECT 1 FROM message_reactions WHERE message_seq=NEW.message_seq AND principal_id=NEW.principal_id AND emoji=NEW.emoji)
  AND ((SELECT COUNT(*) FROM message_reactions WHERE message_seq=NEW.message_seq AND principal_id=NEW.principal_id)>=20
    OR ((SELECT COUNT(DISTINCT emoji) FROM message_reactions WHERE message_seq=NEW.message_seq)>=50
      AND NOT EXISTS (SELECT 1 FROM message_reactions WHERE message_seq=NEW.message_seq AND emoji=NEW.emoji)))
BEGIN
  SELECT RAISE(ABORT, 'reaction_limit');
END;

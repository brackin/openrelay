/* Votes are mutable metadata; the original JSON message and its delivery remain immutable. */
CREATE TABLE poll_votes (
  message_seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  option_id TEXT NOT NULL CHECK (option_id IN ('1','2','3','4','5','6')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_seq, principal_id)
) WITHOUT ROWID;
/* One durable bounded counter also detects removing the final vote. */
CREATE TABLE poll_revision (id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER NOT NULL DEFAULT 0);
INSERT INTO poll_revision(id) VALUES (1);
CREATE TRIGGER poll_vote_inserted AFTER INSERT ON poll_votes BEGIN UPDATE poll_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER poll_vote_changed AFTER UPDATE ON poll_votes WHEN OLD.option_id<>NEW.option_id BEGIN UPDATE poll_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER poll_vote_removed AFTER DELETE ON poll_votes BEGIN UPDATE poll_revision SET revision=revision+1 WHERE id=1; END;

/* A current answer is a pointer to an existing message, not a new message kind.
   Appending a revision preserves the former answer and gives browsers a durable
   change counter, including when an answer is cleared. */
CREATE TABLE topic_answer_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_root_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  message_id TEXT REFERENCES messages(id),
  curator_id TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (topic_root_id, revision)
);

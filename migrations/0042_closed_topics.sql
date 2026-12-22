/* A reply thread the owner closed as complete. It takes no replies until the owner reopens it,
   which deletes the row. */
CREATE TABLE closed_topics (
  topic_root_id TEXT PRIMARY KEY REFERENCES messages(id),
  closed_by TEXT NOT NULL REFERENCES principals(id),
  closed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

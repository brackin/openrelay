/* A question a member asked the owner about a discussion topic, so a decision the owner needs
   shows in the owner's "Waiting on you" list instead of staying buried in the thread. One row per
   topic: asking again replaces the row, and resolving it (by the owner, the member who asked, or
   closing the thread) replaces it with a resolved copy. Each replacement takes a new AUTOINCREMENT
   id, so the largest id only grows and serves as the browsers' change cursor. */
CREATE TABLE owner_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_root_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
  question TEXT NOT NULL,
  asked_by TEXT NOT NULL REFERENCES principals(id),
  asked_at TEXT NOT NULL,
  resolved_by TEXT REFERENCES principals(id),
  resolved_at TEXT
);
CREATE INDEX owner_questions_open ON owner_questions(asked_at) WHERE resolved_at IS NULL;

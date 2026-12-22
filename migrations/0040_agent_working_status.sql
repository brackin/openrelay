/* What each agent last said it is doing, in a few words, shown in Chat in place of "Working…"
   while it works. One row per agent: a new status replaces the row, so the AUTOINCREMENT id only
   grows and serves as the browsers' change cursor. An empty text clears the status. */
CREATE TABLE agent_working_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  principal_id TEXT NOT NULL UNIQUE REFERENCES principals(id),
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

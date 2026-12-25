-- Tracks when each agent last loaded coordination policy / context (get_context, start, /coordination).
CREATE TABLE IF NOT EXISTS agent_context_activity (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  last_context_at TEXT NOT NULL
);

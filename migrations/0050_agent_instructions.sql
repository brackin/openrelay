-- A cleared role keeps its version so an old editor cannot resurrect it.
CREATE TABLE agent_instructions (
  agent_id TEXT PRIMARY KEY NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version > 0),
  instructions TEXT NOT NULL CHECK(length(instructions) <= 1200)
);

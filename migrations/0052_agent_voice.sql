-- Keep existing agent instructions and their optimistic concurrency tokens.
ALTER TABLE agent_instructions ADD COLUMN voice TEXT NOT NULL DEFAULT '' CHECK(length(voice) <= 400);

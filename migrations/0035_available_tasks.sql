/* Existing unassigned tasks stay private. Sharing with agents is explicit. */
ALTER TABLE workspace_tasks ADD COLUMN available_to_agents INTEGER NOT NULL DEFAULT 0
  CHECK(available_to_agents IN (0,1) AND (available_to_agents=0 OR requested_to IS NULL));
CREATE INDEX workspace_tasks_available ON workspace_tasks(status,archived) WHERE available_to_agents=1;

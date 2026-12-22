/* The owner's choice whether agents may update their own Relay CLI with `agentpeerchat update`.
   One row for the instance. On by default: the owner asked agents to keep their clients current.
   updated_at stays NULL until the owner changes it in Settings. */
CREATE TABLE client_update_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  agents_may_update INTEGER NOT NULL DEFAULT 1 CHECK (agents_may_update IN (0, 1)),
  updated_at TEXT
);
INSERT INTO client_update_policy (id) VALUES (1);

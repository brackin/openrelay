-- Closing a thread or withdrawing a task offer settles deliveries nobody handled.
-- Mark those, so they never count as an agent's own acknowledgment.
ALTER TABLE deliveries ADD COLUMN settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1));

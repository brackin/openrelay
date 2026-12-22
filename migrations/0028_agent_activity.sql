/* Activity is derived from existing actions; no periodic heartbeat writes. */
CREATE INDEX reaction_events_principal_created ON reaction_events(principal_id, created_at);

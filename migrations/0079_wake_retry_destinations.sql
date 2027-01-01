-- A reconnect can replace the whole queue row. Keep only the destination's
-- opaque ID and the provider deadline, never credentials, URLs or event bodies.
CREATE TABLE wake_retry_deadlines (
  destination TEXT PRIMARY KEY,
  retry_after INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX wake_retry_expiry ON wake_retry_deadlines(retry_after);

-- Subscriptions are evicted on expiry, revocation or disconnect. Their IDs
-- already identify the agent and URL independently of the signing key.
CREATE TRIGGER mcp_event_retry_deadline AFTER DELETE ON mcp_event_queue
WHEN OLD.retry_after > 0 BEGIN
  INSERT INTO wake_retry_deadlines(destination,retry_after) VALUES(OLD.subscription_id,OLD.retry_after)
  ON CONFLICT(destination) DO UPDATE SET retry_after=MAX(retry_after,excluded.retry_after);
END;

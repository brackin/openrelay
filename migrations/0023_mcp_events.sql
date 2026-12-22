/* MCP callback credentials are private; they never appear in public status. */
CREATE TABLE mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  binding_kind TEXT NOT NULL CHECK(binding_kind IN ('token','grant')),
  binding_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  name TEXT NOT NULL CHECK(name='inbox.ready'),
  arguments TEXT NOT NULL DEFAULT '{}',
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_until INTEGER,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revision TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX mcp_event_subscriptions_principal ON mcp_event_subscriptions(principal_id);
CREATE TABLE mcp_event_limits (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
  delivery_window_start INTEGER NOT NULL DEFAULT 0,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  verification_window_start INTEGER NOT NULL DEFAULT 0,
  verification_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE mcp_event_queue (
  subscription_id TEXT PRIMARY KEY REFERENCES mcp_event_subscriptions(id) ON DELETE CASCADE,
  target_seq INTEGER NOT NULL DEFAULT 0,
  accepted_seq INTEGER NOT NULL DEFAULT 0,
  batch_seq INTEGER,
  event_id TEXT,
  event_body TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','queued','sending','retrying','accepted','failed','rate_limited','expired','revoked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_id TEXT,
  lease_until INTEGER,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_accepted_at INTEGER,
  last_http_status INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX mcp_event_queue_due ON mcp_event_queue(state,next_attempt_at);
/* Inbox delivery and the wake intent commit atomically. No message content is copied. */
CREATE TRIGGER mcp_event_delivery_insert AFTER INSERT ON deliveries
WHEN NEW.wake_requested=1 AND EXISTS(SELECT 1 FROM principals WHERE id=NEW.recipient_id AND kind='agent' AND active=1)
BEGIN
  INSERT INTO mcp_event_queue(subscription_id,target_seq,state,next_attempt_at,updated_at)
  SELECT id,NEW.message_seq,'queued',CAST(unixepoch('subsec')*1000 AS INTEGER)+1000,CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM mcp_event_subscriptions WHERE principal_id=NEW.recipient_id AND expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)
  ON CONFLICT(subscription_id) DO UPDATE SET
    target_seq=MAX(target_seq,NEW.message_seq),
    state=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN state ELSE 'queued' END,
    next_attempt_at=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN next_attempt_at
      ELSE MAX(CAST(unixepoch('subsec')*1000 AS INTEGER)+1000,cooldown_until) END,
    attempts=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN attempts ELSE 0 END,
    batch_seq=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN batch_seq ELSE NULL END,
    event_id=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_id ELSE NULL END,
    event_body=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_body ELSE NULL END,
    updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER);
END;
/* Disabling a principal disconnects callbacks permanently, including their secrets. */
CREATE TRIGGER mcp_event_agent_disabled AFTER UPDATE OF active ON principals
WHEN NEW.active=0 AND OLD.active<>0
BEGIN
  DELETE FROM mcp_event_subscriptions WHERE principal_id=NEW.id;
END;

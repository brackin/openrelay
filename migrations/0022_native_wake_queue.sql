/* Native-server wake credentials are private settings, never part of message exports. */
CREATE TABLE native_wake_targets (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  provider TEXT NOT NULL CHECK (provider = 'grokbot'),
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE native_wake_queue (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  target_seq INTEGER NOT NULL DEFAULT 0,
  accepted_seq INTEGER NOT NULL DEFAULT 0,
  batch_seq INTEGER,
  event_id TEXT,
  state TEXT NOT NULL DEFAULT 'waiting_for_connection' CHECK (state IN ('waiting_for_connection','queued','sending','retrying','accepted','idle','failed','disabled','rate_limited','invalid')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_id TEXT,
  lease_until INTEGER,
  last_attempt_at TEXT,
  last_accepted_at TEXT,
  last_http_status INTEGER,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX native_wake_queue_due ON native_wake_queue(state,next_attempt_at);
/* Creating a delivery and its durable wake intent happens in the same transaction. */
/* Ordinary Team updates have wake_requested=0 and never enter this queue. */
CREATE TRIGGER native_wake_delivery_insert AFTER INSERT ON deliveries
WHEN NEW.wake_requested=1 AND EXISTS (SELECT 1 FROM principals p WHERE p.id=NEW.recipient_id AND p.kind='agent' AND p.active=1)
BEGIN
  INSERT INTO native_wake_queue(principal_id,target_seq,state,next_attempt_at,updated_at)
  VALUES (NEW.recipient_id,NEW.message_seq,
    CASE WHEN EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN 'queued' ELSE 'waiting_for_connection' END,
    CASE WHEN EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN CAST(unixepoch('subsec')*1000 AS INTEGER)+1000 ELSE NULL END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(principal_id) DO UPDATE SET
    target_seq=MAX(target_seq,NEW.message_seq),
    state=CASE
      WHEN state IN ('queued','sending','retrying','rate_limited') THEN state
      WHEN NOT EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN 'waiting_for_connection'
      ELSE 'queued' END,
    next_attempt_at=CASE
      WHEN state IN ('queued','sending','retrying','rate_limited') THEN next_attempt_at
      WHEN NOT EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN NULL
      ELSE MAX(CAST(unixepoch('subsec')*1000 AS INTEGER)+1000,cooldown_until) END,
    attempts=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN attempts ELSE 0 END,
    batch_seq=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN batch_seq ELSE NULL END,
    event_id=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_id ELSE NULL END,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
END;
/* Disabling an identity permanently disconnects its saved wake credential. */
CREATE TRIGGER native_wake_agent_disabled AFTER UPDATE OF active ON principals
WHEN NEW.active=0 AND OLD.active<>0
BEGIN
  DELETE FROM native_wake_targets WHERE principal_id=NEW.id;
  UPDATE native_wake_queue SET state='disabled',next_attempt_at=NULL,lease_id=NULL,lease_until=NULL,
    batch_seq=NULL,event_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE principal_id=NEW.id;
END;

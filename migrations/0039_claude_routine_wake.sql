/* Claude routines (an API trigger at claude.ai/code/routines) join Grok Bot Routines as native
   wake providers. SQLite cannot change a CHECK constraint in place, so the table is rebuilt; the
   two triggers that name it are dropped first and recreated unchanged from 0022. */
DROP TRIGGER native_wake_delivery_insert;
DROP TRIGGER native_wake_agent_disabled;
CREATE TABLE native_wake_targets_next (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  provider TEXT NOT NULL CHECK (provider IN ('grokbot', 'claude')),
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO native_wake_targets_next(principal_id, provider, url, token, revision, updated_at)
  SELECT principal_id, provider, url, token, revision, updated_at FROM native_wake_targets;
DROP TABLE native_wake_targets;
ALTER TABLE native_wake_targets_next RENAME TO native_wake_targets;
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

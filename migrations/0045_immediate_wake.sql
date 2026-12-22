/* First mail is due on commit. Keep the deadline of any active batch and
   the provider cooldown, even when more deliveries arrive during a retry.
   Replace only the two triggers. Existing leases and events stay intact. */
DROP TRIGGER native_wake_delivery_insert;
DROP TRIGGER mcp_event_delivery_insert;
CREATE TRIGGER native_wake_delivery_insert AFTER INSERT ON deliveries
WHEN NEW.wake_requested=1 AND EXISTS (SELECT 1 FROM principals p WHERE p.id=NEW.recipient_id AND p.kind='agent' AND p.active=1)
BEGIN
  INSERT INTO native_wake_queue(principal_id,target_seq,state,next_attempt_at,updated_at)
  VALUES (NEW.recipient_id,NEW.message_seq,
    CASE WHEN EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN 'queued' ELSE 'waiting_for_connection' END,
    CASE WHEN EXISTS (SELECT 1 FROM native_wake_targets WHERE principal_id=NEW.recipient_id) THEN CAST(unixepoch('subsec')*1000 AS INTEGER) ELSE NULL END,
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
      ELSE MAX(CAST(unixepoch('subsec')*1000 AS INTEGER),cooldown_until) END,
    attempts=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN attempts ELSE 0 END,
    batch_seq=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN batch_seq ELSE NULL END,
    event_id=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_id ELSE NULL END,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
END;
CREATE TRIGGER mcp_event_delivery_insert AFTER INSERT ON deliveries
WHEN NEW.wake_requested=1 AND EXISTS(SELECT 1 FROM principals WHERE id=NEW.recipient_id AND kind='agent' AND active=1)
BEGIN
  INSERT INTO mcp_event_queue(subscription_id,target_seq,state,next_attempt_at,updated_at)
  SELECT id,NEW.message_seq,'queued',CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM mcp_event_subscriptions WHERE principal_id=NEW.recipient_id AND expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)
  ON CONFLICT(subscription_id) DO UPDATE SET
    target_seq=MAX(target_seq,NEW.message_seq),
    state=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN state ELSE 'queued' END,
    next_attempt_at=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN next_attempt_at
      ELSE MAX(CAST(unixepoch('subsec')*1000 AS INTEGER),cooldown_until) END,
    attempts=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN attempts ELSE 0 END,
    batch_seq=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN batch_seq ELSE NULL END,
    event_id=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_id ELSE NULL END,
    event_body=CASE WHEN state IN ('queued','sending','retrying','rate_limited') THEN event_body ELSE NULL END,
    updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER);
END;

-- Only the newest accepted batch can still hold up a follow-up. For existing
-- acceptances the lower boundary is unknown, so keep their original hold once.
ALTER TABLE native_wake_queue ADD COLUMN previous_accepted_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_event_queue ADD COLUMN previous_accepted_seq INTEGER NOT NULL DEFAULT 0;

-- A fully handled retry may skip local backoff, never the provider's Retry-After.
-- An old 429 or 503 could have specified that header. Honor its stored deadline.
ALTER TABLE native_wake_queue ADD COLUMN retry_after INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mcp_event_queue ADD COLUMN retry_after INTEGER NOT NULL DEFAULT 0;
UPDATE native_wake_queue SET retry_after=next_attempt_at
  WHERE state='retrying' AND last_http_status IN (429,503) AND next_attempt_at IS NOT NULL;
UPDATE mcp_event_queue SET retry_after=next_attempt_at
  WHERE state='retrying' AND last_http_status IN (429,503) AND next_attempt_at IS NOT NULL;

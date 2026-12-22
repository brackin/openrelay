/* Correlate an owner's retry without storing a recoverable invitation code. */
ALTER TABLE pairings ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX pairing_request ON pairings(created_by, request_id)
  WHERE request_id IS NOT NULL;

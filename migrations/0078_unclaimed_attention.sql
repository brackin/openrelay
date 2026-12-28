-- A partial index cannot exclude rows with a reservation in a different
-- table. Keep just the keys for managed scans, in cursor order. Backfill
-- from the pending index so settled and quiet history stays untouched.
CREATE TABLE unclaimed_attention (
  recipient_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  PRIMARY KEY(recipient_id,message_seq),
  FOREIGN KEY(recipient_id,message_seq) REFERENCES deliveries(recipient_id,message_seq) ON DELETE CASCADE
) WITHOUT ROWID;

INSERT INTO unclaimed_attention
SELECT d.recipient_id,d.message_seq FROM deliveries d INDEXED BY deliveries_pending_attention
WHERE d.acked_at IS NULL AND d.wake_requested=1 AND NOT EXISTS (
  SELECT 1 FROM delivery_turns w WHERE w.recipient_id=d.recipient_id AND w.message_seq=d.message_seq
);

CREATE TRIGGER attention_delivered AFTER INSERT ON deliveries
WHEN NEW.acked_at IS NULL AND NEW.wake_requested=1 BEGIN
  INSERT INTO unclaimed_attention VALUES(NEW.recipient_id,NEW.message_seq);
END;
CREATE TRIGGER attention_settled AFTER UPDATE OF acked_at,wake_requested ON deliveries
WHEN OLD.acked_at IS NULL AND OLD.wake_requested=1 AND (NEW.acked_at IS NOT NULL OR NEW.wake_requested=0) BEGIN
  DELETE FROM unclaimed_attention WHERE recipient_id=NEW.recipient_id AND message_seq=NEW.message_seq;
END;
CREATE TRIGGER attention_restored AFTER UPDATE OF acked_at,wake_requested ON deliveries
WHEN NEW.acked_at IS NULL AND NEW.wake_requested=1 AND (OLD.acked_at IS NOT NULL OR OLD.wake_requested=0)
  AND NOT EXISTS (SELECT 1 FROM delivery_turns WHERE recipient_id=NEW.recipient_id AND message_seq=NEW.message_seq) BEGIN
  INSERT INTO unclaimed_attention VALUES(NEW.recipient_id,NEW.message_seq);
END;
CREATE TRIGGER attention_reserved AFTER INSERT ON delivery_turns BEGIN
  DELETE FROM unclaimed_attention WHERE recipient_id=NEW.recipient_id AND message_seq=NEW.message_seq;
END;
CREATE TRIGGER attention_released AFTER DELETE ON delivery_turns BEGIN
  INSERT OR IGNORE INTO unclaimed_attention
  SELECT recipient_id,message_seq FROM deliveries
  WHERE recipient_id=OLD.recipient_id AND message_seq=OLD.message_seq AND acked_at IS NULL AND wake_requested=1;
END;

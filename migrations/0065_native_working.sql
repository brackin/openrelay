-- A listener can extend one pickup while its native turn is running. Idle leases
-- have no effect on browser presence or the working cursor.
ALTER TABLE receiver_leases ADD COLUMN working_message_id TEXT;

CREATE TRIGGER native_working_renewed AFTER UPDATE ON receiver_leases
WHEN NEW.working_message_id IS NOT NULL OR OLD.working_message_id IS NOT NULL BEGIN
  UPDATE working_revision SET revision = revision + 1;
END;
CREATE TRIGGER native_working_released AFTER DELETE ON receiver_leases
WHEN OLD.working_message_id IS NOT NULL BEGIN
  UPDATE working_revision SET revision = revision + 1;
END;

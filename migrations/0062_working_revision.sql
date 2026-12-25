/* A single revision counter for /browser/working invalidations: advances on
   agent_working_status changes and first delivery ACKs so browsers drop the
   Working line immediately when an agent acknowledges without replying. */
CREATE TABLE working_revision (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL
);
INSERT INTO working_revision SELECT 1, COALESCE(MAX(id), 0) FROM agent_working_status;
CREATE TRIGGER working_status_changed AFTER INSERT ON agent_working_status BEGIN
  UPDATE working_revision SET revision = MAX(revision + 1, NEW.id);
END;
CREATE TRIGGER delivery_acknowledged AFTER UPDATE OF acked_at ON deliveries
WHEN OLD.acked_at IS NULL AND NEW.acked_at IS NOT NULL BEGIN
  UPDATE working_revision SET revision = revision + 1;
END;

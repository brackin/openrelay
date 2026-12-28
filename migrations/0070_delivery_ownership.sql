-- A managed turn belongs to one recipient of one immutable delivery. A crashed
-- worker's uncertain external effects must be reconciled before starting again.
CREATE TABLE delivery_turns (
  recipient_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  attempt TEXT NOT NULL,
  revision INTEGER NOT NULL,
  conversation TEXT NOT NULL,
  human_seq INTEGER NOT NULL,
  reply_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
  PRIMARY KEY(recipient_id,message_seq),
  FOREIGN KEY(recipient_id,message_seq) REFERENCES deliveries(recipient_id,message_seq) ON DELETE CASCADE
);
CREATE INDEX turns_budget ON delivery_turns(recipient_id,conversation,human_seq);
CREATE INDEX turns_attempt ON delivery_turns(recipient_id,attempt);
CREATE TABLE retired_receivers (
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  holder TEXT NOT NULL,
  PRIMARY KEY(principal_id,holder)
) WITHOUT ROWID;
CREATE TRIGGER retire_receiver AFTER DELETE ON receiver_leases BEGIN
  INSERT OR IGNORE INTO retired_receivers VALUES(OLD.principal_id,OLD.holder);
END;
CREATE TRIGGER replace_receiver AFTER UPDATE OF holder ON receiver_leases WHEN OLD.holder<>NEW.holder BEGIN
  INSERT OR IGNORE INTO retired_receivers VALUES(OLD.principal_id,OLD.holder);
END;

-- Keep operation identifiers independent of records that can be deleted.
-- Store digests and identifiers only, never credentials or message bodies.
CREATE TABLE write_receipts (
  actor TEXT NOT NULL, operation TEXT NOT NULL, request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL, resource TEXT,
  PRIMARY KEY(actor,operation,request_key)
) WITHOUT ROWID;
CREATE TABLE task_publications (
  message_seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES workspace_task_operations(id),
  event TEXT NOT NULL
);
CREATE INDEX publications_operation ON task_publications(operation_id);
INSERT INTO task_publications
SELECT m.seq,op.id,json_extract(m.content,'$.event')
FROM workspace_task_operations op CROSS JOIN messages m
WHERE m.sender_id=op.actor_id AND m.idempotency_key>='task:'||op.id AND m.idempotency_key<'task:'||op.id||';'
 AND m.request_hash=op.request_hash AND m.type='json'
 AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.kind')='task'
 AND json_extract(m.content,'$.task_id')=op.task_id AND json_extract(m.content,'$.event') IS NOT NULL END;
CREATE TRIGGER closed_topic_guard BEFORE INSERT ON messages
WHEN NEW.topic_root_id IS NOT NULL AND EXISTS(SELECT 1 FROM closed_topics WHERE topic_root_id=NEW.topic_root_id)
BEGIN SELECT RAISE(ABORT,'thread_closed'); END;

ALTER TABLE native_wake_queue ADD COLUMN event_body TEXT;
ALTER TABLE push_subscriptions ADD COLUMN generation TEXT NOT NULL DEFAULT '';

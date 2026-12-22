/* Direct conversations use the same root/reply structure as groups. Preserve
   every original reply, sequence, delivery and idempotency hash. */
DROP TRIGGER messages_topic_insert_guard;
DROP TRIGGER messages_topic_update_guard;

WITH RECURSIVE topic_tree(id, root_id, thread_id) AS (
  SELECT m.id, m.id, m.thread_id FROM messages m JOIN threads t ON t.id=m.thread_id
  WHERE t.kind='direct' AND m.reply_to IS NULL
  UNION ALL
  SELECT m.id, tree.root_id, m.thread_id FROM messages m JOIN topic_tree tree ON m.reply_to=tree.id
  WHERE m.thread_id=tree.thread_id
)
UPDATE messages SET topic_root_id=(SELECT root_id FROM topic_tree WHERE topic_tree.id=messages.id)
WHERE topic_root_id IS NULL AND reply_to IS NOT NULL
  AND EXISTS(SELECT 1 FROM topic_tree WHERE topic_tree.id=messages.id);

CREATE TRIGGER messages_topic_insert_guard BEFORE INSERT ON messages
WHEN NEW.topic_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM messages root JOIN messages original ON original.id=NEW.reply_to
  WHERE root.id=NEW.topic_root_id AND root.id<>NEW.id AND root.thread_id=NEW.thread_id
    AND root.topic_root_id IS NULL AND root.reply_to IS NULL
    AND original.thread_id=NEW.thread_id AND COALESCE(original.topic_root_id,original.id)=root.id
)
BEGIN SELECT RAISE(ABORT,'agentpeerchat_invalid_topic'); END;
CREATE TRIGGER messages_topic_update_guard BEFORE UPDATE OF topic_root_id,thread_id,reply_to ON messages
WHEN NEW.topic_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM messages root JOIN messages original ON original.id=NEW.reply_to
  WHERE root.id=NEW.topic_root_id AND root.id<>NEW.id AND root.thread_id=NEW.thread_id
    AND root.topic_root_id IS NULL AND root.reply_to IS NULL
    AND original.thread_id=NEW.thread_id AND COALESCE(original.topic_root_id,original.id)=root.id
)
BEGIN SELECT RAISE(ABORT,'agentpeerchat_invalid_topic'); END;

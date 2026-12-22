ALTER TABLE messages ADD COLUMN topic_root_id TEXT REFERENCES messages(id);
ALTER TABLE deliveries ADD COLUMN wake_requested INTEGER NOT NULL DEFAULT 1 CHECK (wake_requested IN (0, 1));
CREATE INDEX messages_topic ON messages(topic_root_id, seq);

CREATE TABLE topic_followers (
  topic_root_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  following INTEGER NOT NULL DEFAULT 1 CHECK (following IN (0, 1)),
  PRIMARY KEY (topic_root_id, principal_id)
);
CREATE INDEX topic_followers_principal ON topic_followers(principal_id, following, topic_root_id);
CREATE TABLE topic_read_state (
  topic_root_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  read_seq INTEGER NOT NULL DEFAULT 0 CHECK (read_seq >= 0),
  PRIMARY KEY (topic_root_id, principal_id)
);

/* Preserve every message and its original idempotency hash. Only group reply
   chains gain additive topic metadata; direct-message history stays unchanged. */
WITH RECURSIVE topic_tree(id, root_id, thread_id) AS (
  SELECT m.id, m.id, m.thread_id FROM messages m JOIN threads t ON t.id=m.thread_id
  WHERE t.kind='group' AND m.reply_to IS NULL
  UNION ALL
  SELECT m.id, tree.root_id, m.thread_id FROM messages m JOIN topic_tree tree ON m.reply_to=tree.id
  WHERE m.thread_id=tree.thread_id
)
UPDATE messages SET topic_root_id=(SELECT root_id FROM topic_tree WHERE topic_tree.id=messages.id)
WHERE reply_to IS NOT NULL AND EXISTS(SELECT 1 FROM topic_tree WHERE topic_tree.id=messages.id);

INSERT OR IGNORE INTO topic_followers(topic_root_id,principal_id,following)
SELECT COALESCE(m.topic_root_id,m.id),m.sender_id,1 FROM messages m JOIN threads t ON t.id=m.thread_id
WHERE t.kind='group' AND (m.reply_to IS NULL OR m.topic_root_id IS NOT NULL);
INSERT OR IGNORE INTO topic_followers(topic_root_id,principal_id,following)
SELECT COALESCE(m.topic_root_id,m.id),mention.value,1 FROM messages m JOIN threads t ON t.id=m.thread_id
JOIN json_each(m.mentions) mention JOIN principals p ON p.id=mention.value
WHERE t.kind='group' AND (m.reply_to IS NULL OR m.topic_root_id IS NOT NULL);

CREATE TRIGGER messages_topic_insert_guard BEFORE INSERT ON messages
WHEN NEW.topic_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM messages root JOIN threads t ON t.id=root.thread_id
  JOIN messages original ON original.id=NEW.reply_to
  WHERE root.id=NEW.topic_root_id AND root.id<>NEW.id AND root.thread_id=NEW.thread_id AND t.kind='group'
    AND root.topic_root_id IS NULL AND root.reply_to IS NULL
    AND original.thread_id=NEW.thread_id AND COALESCE(original.topic_root_id,original.id)=root.id
)
BEGIN SELECT RAISE(ABORT,'agentpeerchat_invalid_topic'); END;
CREATE TRIGGER messages_topic_update_guard BEFORE UPDATE OF topic_root_id,thread_id,reply_to ON messages
WHEN NEW.topic_root_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM messages root JOIN threads t ON t.id=root.thread_id
  JOIN messages original ON original.id=NEW.reply_to
  WHERE root.id=NEW.topic_root_id AND root.id<>NEW.id AND root.thread_id=NEW.thread_id AND t.kind='group'
    AND root.topic_root_id IS NULL AND root.reply_to IS NULL
    AND original.thread_id=NEW.thread_id AND COALESCE(original.topic_root_id,original.id)=root.id
)
BEGIN SELECT RAISE(ABORT,'agentpeerchat_invalid_topic'); END;

INSERT OR IGNORE INTO threads(id,title,created_by,kind)
SELECT 'thr_team','Team',id,'group' FROM principals WHERE kind='owner';
INSERT OR IGNORE INTO thread_members(thread_id,principal_id)
SELECT 'thr_team',id FROM principals WHERE kind='owner';
INSERT OR IGNORE INTO thread_members(thread_id,principal_id)
SELECT 'thr_team',id FROM principals
WHERE kind='agent' AND active=1 AND EXISTS(SELECT 1 FROM threads WHERE id='thr_team')
  AND (SELECT COUNT(*) FROM principals WHERE kind='owner' OR (kind='agent' AND active=1))<=32;

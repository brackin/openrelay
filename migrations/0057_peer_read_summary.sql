-- Incremental peer read summaries for threads and topics.
-- Keeps MAX(seq) and MAX(read_at) independent per reader without scanning message_reads.
CREATE TABLE thread_peer_reads (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  last_read_seq INTEGER NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, principal_id)
);
CREATE INDEX thread_peer_reads_order
  ON thread_peer_reads(thread_id, last_read_seq DESC, principal_id);

CREATE TABLE topic_peer_reads (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  topic_root_id TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  last_read_seq INTEGER NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, topic_root_id, principal_id)
);
CREATE INDEX topic_peer_reads_order
  ON topic_peer_reads(thread_id, topic_root_id, last_read_seq DESC, principal_id);

INSERT INTO thread_peer_reads(thread_id, principal_id, last_read_seq, last_read_at)
SELECT m.thread_id, r.principal_id, MAX(m.seq), MAX(r.read_at)
FROM message_reads r
JOIN messages m ON m.seq = r.message_seq
GROUP BY m.thread_id, r.principal_id;

INSERT INTO topic_peer_reads(thread_id, topic_root_id, principal_id, last_read_seq, last_read_at)
SELECT
  m.thread_id,
  CASE WHEN m.topic_root_id IS NOT NULL THEN m.topic_root_id ELSE m.id END,
  r.principal_id,
  MAX(m.seq),
  MAX(r.read_at)
FROM message_reads r
JOIN messages m ON m.seq = r.message_seq
WHERE m.topic_root_id IS NOT NULL OR m.reply_to IS NULL
GROUP BY
  m.thread_id,
  CASE WHEN m.topic_root_id IS NOT NULL THEN m.topic_root_id ELSE m.id END,
  r.principal_id;

CREATE TRIGGER message_reads_peer_summary_insert
AFTER INSERT ON message_reads
BEGIN
  INSERT INTO thread_peer_reads(thread_id, principal_id, last_read_seq, last_read_at)
  SELECT m.thread_id, NEW.principal_id, m.seq, NEW.read_at
  FROM messages m WHERE m.seq = NEW.message_seq
  ON CONFLICT(thread_id, principal_id) DO UPDATE SET
    last_read_seq = MAX(thread_peer_reads.last_read_seq, excluded.last_read_seq),
    last_read_at = MAX(thread_peer_reads.last_read_at, excluded.last_read_at);

  INSERT INTO topic_peer_reads(thread_id, topic_root_id, principal_id, last_read_seq, last_read_at)
  SELECT
    m.thread_id,
    CASE WHEN m.topic_root_id IS NOT NULL THEN m.topic_root_id ELSE m.id END,
    NEW.principal_id,
    m.seq,
    NEW.read_at
  FROM messages m
  WHERE m.seq = NEW.message_seq AND (m.topic_root_id IS NOT NULL OR m.reply_to IS NULL)
  ON CONFLICT(thread_id, topic_root_id, principal_id) DO UPDATE SET
    last_read_seq = MAX(topic_peer_reads.last_read_seq, excluded.last_read_seq),
    last_read_at = MAX(topic_peer_reads.last_read_at, excluded.last_read_at);
END;

CREATE TRIGGER message_reads_peer_summary_update
AFTER UPDATE OF read_at ON message_reads
BEGIN
  UPDATE thread_peer_reads
  SET last_read_at = (
    SELECT MAX(r.read_at) FROM message_reads r
    JOIN messages m ON m.seq = r.message_seq
    WHERE m.thread_id = thread_peer_reads.thread_id AND r.principal_id = NEW.principal_id
  )
  WHERE thread_id = (SELECT thread_id FROM messages WHERE seq = NEW.message_seq)
    AND principal_id = NEW.principal_id;

  UPDATE topic_peer_reads
  SET last_read_at = (
    SELECT MAX(r.read_at) FROM message_reads r
    JOIN messages m ON m.seq = r.message_seq
    WHERE m.thread_id = topic_peer_reads.thread_id
      AND (m.id = topic_peer_reads.topic_root_id OR m.topic_root_id = topic_peer_reads.topic_root_id)
      AND r.principal_id = NEW.principal_id
  )
  WHERE thread_id = (SELECT thread_id FROM messages WHERE seq = NEW.message_seq)
    AND topic_root_id = (
      SELECT CASE WHEN topic_root_id IS NOT NULL THEN topic_root_id ELSE id END
      FROM messages WHERE seq = NEW.message_seq AND (topic_root_id IS NOT NULL OR reply_to IS NULL)
    )
    AND principal_id = NEW.principal_id;
END;

CREATE TRIGGER message_reads_peer_summary_delete
AFTER DELETE ON message_reads
WHEN EXISTS (
  SELECT 1 FROM thread_peer_reads r
  JOIN messages m ON m.thread_id = r.thread_id
  WHERE m.seq = OLD.message_seq AND r.principal_id = OLD.principal_id
)
BEGIN
  DELETE FROM thread_peer_reads
  WHERE thread_id = (SELECT thread_id FROM messages WHERE seq = OLD.message_seq)
    AND principal_id = OLD.principal_id;

  INSERT INTO thread_peer_reads(thread_id, principal_id, last_read_seq, last_read_at)
  SELECT m.thread_id, r.principal_id, MAX(m.seq), MAX(r.read_at)
  FROM message_reads r
  JOIN messages m ON m.seq = r.message_seq
  WHERE m.thread_id = (SELECT thread_id FROM messages WHERE seq = OLD.message_seq)
    AND r.principal_id = OLD.principal_id
  GROUP BY m.thread_id, r.principal_id;

  DELETE FROM topic_peer_reads
  WHERE thread_id = (SELECT thread_id FROM messages WHERE seq = OLD.message_seq)
    AND topic_root_id = (
      SELECT CASE WHEN topic_root_id IS NOT NULL THEN topic_root_id ELSE id END
      FROM messages WHERE seq = OLD.message_seq AND (topic_root_id IS NOT NULL OR reply_to IS NULL)
    )
    AND principal_id = OLD.principal_id;

  INSERT INTO topic_peer_reads(thread_id, topic_root_id, principal_id, last_read_seq, last_read_at)
  SELECT
    m.thread_id,
    CASE WHEN m.topic_root_id IS NOT NULL THEN m.topic_root_id ELSE m.id END,
    r.principal_id,
    MAX(m.seq),
    MAX(r.read_at)
  FROM message_reads r
  JOIN messages m ON m.seq = r.message_seq
  WHERE m.thread_id = (SELECT thread_id FROM messages WHERE seq = OLD.message_seq)
    AND (m.id = (
      SELECT CASE WHEN topic_root_id IS NOT NULL THEN topic_root_id ELSE id END
      FROM messages WHERE seq = OLD.message_seq AND (topic_root_id IS NOT NULL OR reply_to IS NULL)
    ) OR m.topic_root_id = (
      SELECT CASE WHEN topic_root_id IS NOT NULL THEN topic_root_id ELSE id END
      FROM messages WHERE seq = OLD.message_seq AND (topic_root_id IS NOT NULL OR reply_to IS NULL)
    ))
    AND r.principal_id = OLD.principal_id
  GROUP BY
    m.thread_id,
    CASE WHEN m.topic_root_id IS NOT NULL THEN m.topic_root_id ELSE m.id END,
    r.principal_id;
END;

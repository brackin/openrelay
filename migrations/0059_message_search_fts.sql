-- Full-text search index over text messages, maintained automatically on insert, edit, and delete.
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body,
  tokenize = 'unicode61'
);

INSERT INTO messages_fts(rowid, body)
SELECT seq, json_extract(content, '$')
FROM messages
WHERE type = 'text' AND json_type(content) = 'text';

CREATE TRIGGER IF NOT EXISTS messages_fts_insert
AFTER INSERT ON messages
WHEN NEW.type = 'text' AND json_type(NEW.content) = 'text'
BEGIN
  INSERT INTO messages_fts(rowid, body) VALUES (NEW.seq, json_extract(NEW.content, '$'));
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_update
AFTER UPDATE OF content ON messages
BEGIN
  DELETE FROM messages_fts WHERE rowid = OLD.seq;
  INSERT INTO messages_fts(rowid, body)
  SELECT NEW.seq, json_extract(NEW.content, '$')
  WHERE NEW.type = 'text' AND json_type(NEW.content) = 'text';
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_delete
AFTER DELETE ON messages
BEGIN
  DELETE FROM messages_fts WHERE rowid = OLD.seq;
END;

-- A quiet inbox should seek only events on this author's messages. Keep
-- membership out of the index so joining or leaving takes effect at read time.
CREATE TABLE reaction_author_events (
  author_id TEXT NOT NULL REFERENCES principals(id),
  event_seq INTEGER NOT NULL,
  PRIMARY KEY(author_id,event_seq)
) WITHOUT ROWID;

INSERT INTO reaction_author_events
SELECT m.sender_id,e.seq FROM reaction_events e JOIN messages m ON m.seq=e.message_seq
WHERE m.sender_id<>e.principal_id;

CREATE TRIGGER reaction_author_insert AFTER INSERT ON reaction_events BEGIN
  INSERT INTO reaction_author_events
  SELECT sender_id,NEW.seq FROM messages WHERE seq=NEW.message_seq AND sender_id<>NEW.principal_id;
END;

-- Channel deletion removes events before messages. Use both keys for the
-- delete instead of maintaining a second index on every reaction.
CREATE TRIGGER reaction_author_delete AFTER DELETE ON reaction_events BEGIN
  DELETE FROM reaction_author_events
  WHERE author_id=(SELECT sender_id FROM messages WHERE seq=OLD.message_seq) AND event_seq=OLD.seq;
END;

CREATE TRIGGER reaction_author_change AFTER UPDATE OF sender_id ON messages
WHEN NEW.sender_id<>OLD.sender_id BEGIN
  DELETE FROM reaction_author_events WHERE author_id=OLD.sender_id
    AND event_seq IN (SELECT seq FROM reaction_events WHERE message_seq=NEW.seq);
  INSERT INTO reaction_author_events
  SELECT NEW.sender_id,seq FROM reaction_events WHERE message_seq=NEW.seq AND principal_id<>NEW.sender_id;
END;

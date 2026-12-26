-- Root pages keep their sequence order even after a long run of replies.
CREATE INDEX messages_thread_roots ON messages(thread_id,seq)
  WHERE topic_root_id IS NULL AND reply_to IS NULL;

-- Requesters keep access even if they leave a task's conversation.
CREATE INDEX workspace_tasks_requester ON workspace_tasks(requester_id);

-- A browser unread summary proves all earlier messages were seen or self-sent.
-- Normal appends, new reads, edits and ACKs preserve that fact. Invalidate the
-- in-memory bound on backfills and changes that can make an old message unread.
CREATE TABLE unread_revision (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  revision INTEGER NOT NULL
);
INSERT INTO unread_revision VALUES(1,0);

CREATE TRIGGER unread_backfill AFTER INSERT ON messages
WHEN NEW.seq <= (SELECT seq FROM sqlite_sequence WHERE name='messages') BEGIN
  UPDATE unread_revision SET revision=revision+1;
END;
CREATE TRIGGER unread_sender_change AFTER UPDATE ON messages
WHEN NEW.seq<>OLD.seq OR NEW.sender_id<>OLD.sender_id BEGIN
  UPDATE unread_revision SET revision=revision+1;
END;
CREATE TRIGGER unread_seen_delete AFTER DELETE ON browser_message_reads BEGIN
  UPDATE unread_revision SET revision=revision+1;
END;
CREATE TRIGGER unread_seen_move AFTER UPDATE ON browser_message_reads
WHEN NEW.message_seq<>OLD.message_seq OR NEW.principal_id<>OLD.principal_id BEGIN
  UPDATE unread_revision SET revision=revision+1;
END;

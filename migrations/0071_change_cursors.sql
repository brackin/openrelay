-- Ordinary rowids can be reused after a channel is deleted. Keep the public
-- creation cursor stable, including for clients holding pre-upgrade cursors.
CREATE TABLE creation_cursor (seq INTEGER NOT NULL);
INSERT INTO creation_cursor SELECT COALESCE(MAX(rowid),0) FROM threads;
CREATE TRIGGER record_thread AFTER INSERT ON threads BEGIN
  UPDATE creation_cursor SET seq=MAX(seq+1,NEW.rowid);
  UPDATE threads SET rowid=(SELECT seq FROM creation_cursor) WHERE rowid=NEW.rowid AND NEW.rowid<(SELECT seq FROM creation_cursor);
END;
CREATE TABLE membership_versions (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL
);
INSERT INTO membership_versions SELECT principal_id,MAX(rowid) FROM thread_members GROUP BY principal_id;
CREATE TABLE discovery_version (singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL, topics INTEGER NOT NULL);
INSERT INTO discovery_version SELECT 1,COALESCE(MAX(rowid),0),0 FROM thread_members;
CREATE TRIGGER member_joined AFTER INSERT ON thread_members BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=NEW.thread_id;
  UPDATE discovery_version SET revision=MAX(revision+1,NEW.rowid);
  INSERT INTO membership_versions SELECT NEW.principal_id,revision FROM discovery_version WHERE singleton=1
    ON CONFLICT(principal_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER member_left AFTER DELETE ON thread_members BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=OLD.thread_id;
  UPDATE discovery_version SET revision=revision+1;
  UPDATE membership_versions SET revision=(SELECT revision FROM discovery_version) WHERE principal_id=OLD.principal_id;
END;
CREATE TABLE topic_versions (
  root TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, revision INTEGER NOT NULL
);
CREATE TRIGGER topic_closed AFTER INSERT ON closed_topics BEGIN
  UPDATE discovery_version SET topics=topics+1;
  INSERT INTO topic_versions VALUES(NEW.topic_root_id,1) ON CONFLICT(root) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER topic_reopened AFTER DELETE ON closed_topics BEGIN
  UPDATE discovery_version SET topics=topics+1;
  INSERT INTO topic_versions VALUES(OLD.topic_root_id,1) ON CONFLICT(root) DO UPDATE SET revision=revision+1;
END;

-- Deletion confirmation includes changes that do not append a message.
ALTER TABLE custom_channels ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER channel_edit AFTER INSERT ON message_edits BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=(SELECT thread_id FROM messages WHERE id=NEW.message_id);
END;
CREATE TRIGGER channel_reaction AFTER INSERT ON reaction_events BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=(SELECT thread_id FROM messages WHERE seq=NEW.message_seq);
END;
CREATE TRIGGER channel_question AFTER INSERT ON owner_questions BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=(SELECT thread_id FROM messages WHERE id=NEW.topic_root_id);
END;
CREATE TRIGGER channel_topic_change AFTER INSERT ON closed_topics BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=(SELECT thread_id FROM messages WHERE id=NEW.topic_root_id);
END;
CREATE TRIGGER channel_topic_reopen AFTER DELETE ON closed_topics BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=(SELECT thread_id FROM messages WHERE id=OLD.topic_root_id);
END;

ALTER TABLE principals ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER principal_changed AFTER UPDATE OF name,active,avatar,description,archived_at ON principals
WHEN OLD.name<>NEW.name OR OLD.active<>NEW.active OR OLD.avatar IS NOT NEW.avatar
 OR OLD.description<>NEW.description OR OLD.archived_at IS NOT NEW.archived_at BEGIN
  UPDATE principals SET revision=revision+1 WHERE id=NEW.id;
END;
ALTER TABLE agent_working_status ADD COLUMN attempt TEXT;
ALTER TABLE topic_followers ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER channel_rename AFTER UPDATE OF title ON threads WHEN OLD.title<>NEW.title BEGIN
  UPDATE custom_channels SET revision=revision+1 WHERE thread_id=NEW.id;
END;
CREATE TRIGGER membership_changed AFTER UPDATE OF principal_id,thread_id ON thread_members BEGIN
  UPDATE discovery_version SET revision=revision+1;
  INSERT INTO membership_versions SELECT NEW.principal_id,revision FROM discovery_version
    WHERE singleton=1 ON CONFLICT(principal_id) DO UPDATE SET revision=excluded.revision;
  UPDATE membership_versions SET revision=(SELECT revision FROM discovery_version) WHERE principal_id=OLD.principal_id;
END;

-- A newly written receipt must not reuse a cursor held by a polling browser,
-- even if channel deletion removed the previous highest row.
CREATE TABLE deleted_read_cursors (
  singleton INTEGER PRIMARY KEY, agent INTEGER NOT NULL, browser INTEGER NOT NULL
);
INSERT INTO deleted_read_cursors VALUES(1,0,0);
CREATE TRIGGER remember_agent_cursor AFTER DELETE ON message_reads BEGIN
  UPDATE deleted_read_cursors SET agent=MAX(agent,OLD.rowid);
END;
CREATE TRIGGER remember_browser_cursor AFTER DELETE ON browser_message_reads BEGIN
  UPDATE deleted_read_cursors SET browser=MAX(browser,OLD.rowid);
END;
CREATE TRIGGER advance_agent_cursor AFTER INSERT ON message_reads
WHEN NEW.rowid<=(SELECT agent FROM deleted_read_cursors) BEGIN
  UPDATE message_reads SET rowid=(SELECT agent+1 FROM deleted_read_cursors) WHERE rowid=NEW.rowid;
END;
CREATE TRIGGER advance_browser_cursor AFTER INSERT ON browser_message_reads
WHEN NEW.rowid<=(SELECT browser FROM deleted_read_cursors) BEGIN
  UPDATE browser_message_reads SET rowid=(SELECT browser+1 FROM deleted_read_cursors) WHERE rowid=NEW.rowid;
END;

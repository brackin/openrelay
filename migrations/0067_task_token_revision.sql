/* Local writes that can change the ordered (id, revision) pairs in taskChangeToken.
   Only the process cache uses this counter. Each lookup checks the viewer's
   current kind and active status directly in principals. */
CREATE TABLE task_token_revision (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL
);
INSERT INTO task_token_revision VALUES (1, 0);

CREATE TRIGGER task_token_task_insert AFTER INSERT ON workspace_tasks BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_task_update AFTER UPDATE ON workspace_tasks BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_task_delete AFTER DELETE ON workspace_tasks BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;

CREATE TRIGGER task_token_grant_insert AFTER INSERT ON workspace_task_access BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_grant_update AFTER UPDATE ON workspace_task_access BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_grant_delete AFTER DELETE ON workspace_task_access BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;

CREATE TRIGGER task_token_member_insert AFTER INSERT ON thread_members BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_member_update AFTER UPDATE ON thread_members BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;
CREATE TRIGGER task_token_member_delete AFTER DELETE ON thread_members BEGIN
  UPDATE task_token_revision SET revision=revision+1;
END;

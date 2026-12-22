/* Tasks are shared records, not mutable chat text. Delivery rows and their
   existing wake-outbox triggers are committed with task operation receipts. */
CREATE TABLE workspace_tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description)<=12000),
  requester_id TEXT NOT NULL REFERENCES principals(id),
  requested_to TEXT REFERENCES principals(id),
  accepted_by TEXT REFERENCES principals(id),
  accepted_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','accepted','blocked','done')),
  blocked_reason TEXT NOT NULL DEFAULT '' CHECK(length(blocked_reason)<=4000),
  blocked_on TEXT REFERENCES principals(id),
  result TEXT NOT NULL DEFAULT '' CHECK(length(result)<=12000),
  due_at TEXT,
  due_timezone TEXT,
  completed_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  thread_id TEXT REFERENCES threads(id),
  source_message_id TEXT REFERENCES messages(id),
  page_id TEXT REFERENCES workspace_pages(id),
  /* A section is a checked navigation hint. Pages replace their section rows
     during an edit; a deleted section must not delete its independent task. */
  section_id TEXT,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740990),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES principals(id),
  CHECK(section_id IS NULL OR page_id IS NOT NULL),
  CHECK(source_message_id IS NULL OR thread_id IS NOT NULL),
  CHECK(due_timezone IS NULL OR due_at IS NOT NULL),
  CHECK((status='open' AND accepted_by IS NULL AND accepted_at IS NULL) OR status<>'open'),
  CHECK(status NOT IN ('accepted','blocked') OR accepted_by IS NOT NULL),
  CHECK(status<>'blocked' OR length(trim(blocked_reason))>0),
  CHECK(status<>'done' OR (length(trim(result))>0 AND completed_at IS NOT NULL))
);
CREATE INDEX workspace_tasks_thread ON workspace_tasks(thread_id,archived,status);
CREATE INDEX workspace_tasks_requested ON workspace_tasks(requested_to,archived,status);
CREATE INDEX workspace_tasks_accepted ON workspace_tasks(accepted_by,archived,status);
CREATE INDEX workspace_tasks_page ON workspace_tasks(page_id);
CREATE INDEX workspace_tasks_source ON workspace_tasks(source_message_id);
/* Standalone collaborators retain read access after releasing responsibility.
   Conversation-scoped tasks always use current membership instead. */
CREATE TABLE workspace_task_access (
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  PRIMARY KEY(task_id,principal_id)
) WITHOUT ROWID;
CREATE INDEX workspace_task_access_principal ON workspace_task_access(principal_id,task_id);
CREATE TABLE workspace_task_operations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES principals(id),
  operation_key TEXT NOT NULL CHECK(length(operation_key) BETWEEN 1 AND 160),
  request_hash TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id),
  revision INTEGER NOT NULL CHECK(revision>0),
  changed INTEGER NOT NULL CHECK(changed IN (0,1)),
  action TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  created_at TEXT NOT NULL,
  UNIQUE(actor_id,operation_key)
);
CREATE INDEX workspace_task_operations_task ON workspace_task_operations(task_id);
CREATE TABLE workspace_task_history (
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id),
  revision INTEGER NOT NULL CHECK(revision>0),
  operation_id TEXT NOT NULL UNIQUE REFERENCES workspace_task_operations(id),
  actor_id TEXT NOT NULL REFERENCES principals(id),
  action TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,revision)
) WITHOUT ROWID;

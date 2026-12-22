/* Shared Wiki documents are independent of immutable chat messages and reads.
   Parentage organizes pages; access never inherits through the tree. */
CREATE TABLE workspace_pages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  collection TEXT NOT NULL DEFAULT 'notes' CHECK (collection IN ('context','projects','trips','notes')),
  parent_id TEXT REFERENCES workspace_pages(id),
  created_by TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  thread_id TEXT REFERENCES threads(id),
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX workspace_pages_parent ON workspace_pages(parent_id);
CREATE INDEX workspace_pages_thread ON workspace_pages(thread_id);
CREATE TABLE workspace_page_sections (
  page_id TEXT NOT NULL REFERENCES workspace_pages(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 49),
  heading TEXT NOT NULL DEFAULT '' CHECK (length(heading) <= 120),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 50000),
  source_url TEXT,
  checked_at TEXT,
  status TEXT NOT NULL DEFAULT 'uncertain' CHECK (status IN ('confirmed','uncertain','disputed')),
  PRIMARY KEY (page_id,id),
  UNIQUE (page_id,position)
) WITHOUT ROWID;
CREATE TABLE workspace_page_access (
  page_id TEXT NOT NULL REFERENCES workspace_pages(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL CHECK (role IN ('reader','editor')),
  PRIMARY KEY (page_id,principal_id)
) WITHOUT ROWID;
CREATE INDEX workspace_page_access_principal ON workspace_page_access(principal_id,page_id);
/* Receipts include successful no-ops. They persist with the page, so a delayed
   retry cannot reinterpret an old edit after another writer changed the page. */
CREATE TABLE workspace_page_operations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES principals(id),
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 160),
  request_hash TEXT NOT NULL,
  page_id TEXT NOT NULL REFERENCES workspace_pages(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  changed INTEGER NOT NULL CHECK (changed IN (0,1)),
  action TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  created_at TEXT NOT NULL,
  UNIQUE (actor_id,operation_key)
);
CREATE INDEX workspace_page_operations_page ON workspace_page_operations(page_id);
CREATE TABLE workspace_page_history (
  page_id TEXT NOT NULL REFERENCES workspace_pages(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  operation_id TEXT NOT NULL UNIQUE REFERENCES workspace_page_operations(id),
  actor_id TEXT NOT NULL REFERENCES principals(id),
  action TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (page_id,revision)
) WITHOUT ROWID;

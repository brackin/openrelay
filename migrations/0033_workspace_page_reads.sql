/* Quiet retrieval state, independent of chat deliveries, ACKs and wake queues.
   The empty unit is page metadata/ordered section IDs; others are section IDs. */
CREATE TABLE workspace_page_changes (
  page_id TEXT NOT NULL REFERENCES workspace_pages(id) ON DELETE CASCADE,
  unit_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (page_id,unit_id)
) WITHOUT ROWID;
CREATE TABLE workspace_page_reads (
  page_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (page_id,unit_id,principal_id),
  FOREIGN KEY (page_id,unit_id) REFERENCES workspace_page_changes(page_id,unit_id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX workspace_page_reads_principal ON workspace_page_reads(principal_id,page_id);
/* Previous reads were not tracked. Existing accessible pages start undiscovered. */
INSERT INTO workspace_page_changes(page_id,unit_id,revision) SELECT id,'',revision FROM workspace_pages;
INSERT INTO workspace_page_changes(page_id,unit_id,revision)
  SELECT s.page_id,s.id,p.revision FROM workspace_page_sections s JOIN workspace_pages p ON p.id=s.page_id;

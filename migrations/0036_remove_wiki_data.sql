/* The Wiki was removed from the product. Delete its data: drop its tables child
   first. workspace_pages stays as an empty table, because workspace_tasks still
   declares a foreign key to it. Dropping it would make every later write to
   workspace_tasks fail, and rebuilding that table needs foreign keys off, which
   a migration transaction cannot change. Task links to pages are cleared first. */
DROP TABLE workspace_page_reads;
DROP TABLE workspace_page_changes;
DROP TABLE workspace_page_history;
DROP TABLE workspace_page_operations;
DROP TABLE workspace_page_access;
DROP TABLE workspace_page_sections;
UPDATE workspace_tasks SET section_id=NULL, page_id=NULL WHERE page_id IS NOT NULL;
DELETE FROM workspace_pages;
DROP INDEX workspace_pages_parent;
DROP INDEX workspace_pages_thread;
DROP INDEX workspace_tasks_page;

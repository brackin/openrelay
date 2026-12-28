-- The second built-in was an ordinary group in storage. Keep it as such
-- whenever there is history, a saved target or an active reference. Its
-- members and links keep their IDs. New workspaces never create this row.
CREATE TEMP TABLE unused_builtin AS
SELECT id FROM threads t
WHERE t.id='thr_random' AND t.kind='group' AND t.title='Random'
  AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_tasks WHERE thread_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_pages WHERE thread_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM agent_working_status WHERE thread_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM owner_login_grants WHERE thread_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM custom_channels WHERE thread_id=t.id);
DELETE FROM thread_members WHERE thread_id IN (SELECT id FROM unused_builtin);
DELETE FROM threads WHERE id IN (SELECT id FROM unused_builtin);
DROP TABLE unused_builtin;

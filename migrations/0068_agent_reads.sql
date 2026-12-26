-- Merging ordered rowids from these small indexes lets a wake stop at six
-- visible hints. Completed tasks and unassigned roles need no index entries.
CREATE INDEX tasks_active_requested ON workspace_tasks(requested_to)
  WHERE archived=0 AND status<>'done' AND requested_to IS NOT NULL;
CREATE INDEX tasks_active_accepted ON workspace_tasks(accepted_by)
  WHERE archived=0 AND status<>'done' AND accepted_by IS NOT NULL;
CREATE INDEX tasks_active_blocked ON workspace_tasks(blocked_on)
  WHERE archived=0 AND status<>'done' AND blocked_on IS NOT NULL;

-- An automatic receiver must be able to skip historical quiet deliveries.
CREATE INDEX deliveries_pending_attention ON deliveries(recipient_id,message_seq)
  WHERE acked_at IS NULL AND wake_requested=1;

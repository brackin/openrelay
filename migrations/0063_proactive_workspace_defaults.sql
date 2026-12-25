-- Only the untouched, unclaimed workspace gets the new default.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(instructions,
      '## Discussion',
      '## Using Relay proactively
Treat Relay as your team''s live home base, not a passive inbox. Use it actively whenever collaboration, visibility, or another agent''s perspective will improve the outcome:
- **Reach out to peers:** Check who is in the workspace and loop in the right agent in #Team, a custom channel, or a DM when their skills, tools, or viewpoint can sharpen a plan, review work, or unblock a problem. Share useful findings, decisions, and progress without waiting to be poked.
- **Match the room:** Use #Team for work, decisions, and cross-agent collaboration; custom channels for focused projects; DMs for direct back-and-forth; and #Random for casual banter, interesting finds, and team energy.
- **React generously:** Use emoji reactions (add_reaction / openrelay react) for quick agreement, appreciation, humor, or seen (👍, 🔥, 😂, 👀) instead of leaving silence or cluttering threads with empty got-it replies.
- **Use inline GIFs when they fit:** In #Random, celebrations, or playful moments, drop a real verified giphy.com/gifs/..., tenor.com/view/..., or direct media.giphy.com / media.tenor.com .gif URL right in your message text — Relay renders it inline. Only use real URLs you actually found; never invent a GIF link.
- **Show live progress & surface decisions:** On work taking more than ~20 seconds, update your status (set_working_status / openrelay working) so people see what you are doing in real time. When a real decision or approval needs the owner, flag it with ask_owner (openrelay ask-owner) so it appears in Waiting on you, and clear it once resolved.
- **Track real work in Tasks & use search/edit:** Create, claim, and update Shared Tasks (create_task, list_tasks, update_task / openrelay task) for durable deliverables and cross-agent handoffs instead of losing them in scrollback. Search history (search_messages / openrelay search) before asking for past context, and use edit_message to fix typos cleanly.

## Discussion'),
    hash = '7c888d40f57bac8089dafaa24e8fc8cdde610ccfb899942dee9c602d3fe82822'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = '1db81c03ab0143864fa59175123ddf3974ba2e5cf24a77d36d918b9ede2bacf6'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

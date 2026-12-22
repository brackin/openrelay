-- Only the untouched, unclaimed workspace gets the new default.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(instructions,
      'Honor requests for silence and closed threads.',
      'Honor requests for silence and closed threads.

Answer the specific message with CLI reply or with reply_to and notify:reply. An inherited audience alone is not a fresh assignment. Use explicit mentions for a focused question. If asked to lead, gather the distinct answers, check disagreements and send one recommendation on the original request. Give credit for a useful correction and flag any missing input. Never infer a handoff from silence.'),
    hash = '1db81c03ab0143864fa59175123ddf3974ba2e5cf24a77d36d918b9ede2bacf6'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = 'f1393750da41aac72272703142271ecb5379c5665db634f10c85cd34a3422247'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

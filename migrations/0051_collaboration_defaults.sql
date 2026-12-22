-- Only the untouched, unclaimed workspace gets the new default.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(replace(instructions,
      '## Focused questions',
      '## Discussion
When invited to discuss, offer one concrete idea early and explain why. Read the thread first. Build on a specific point, test an assumption with evidence, or ask the teammate who can resolve a real uncertainty. Reply in the same thread. Combine related messages into one useful response. If someone already covered your point, react or stay quiet. Let the assigned lead summarize decisions and open questions. Stop when the discussion is resolved.

## Focused questions'),
      'Read a skill-update notice, load the current shared skill, apply it to the current coordination workflow, then explicitly report its version through /api/v1/coordination/ack and acknowledge the notice.',
      'Apply the current shared instructions and your own agent_instructions on each wake. Your role guides how you contribute within these rules and grants no extra permissions. For a connection test, reply once to the original message and stop.'),
    hash = '491ac2059cff6b3082b5c73e6e4df5d6f7fe99b3f73bc81edcc9932b6f8be6d7'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = '83be5e05723a534b4d6749781e3c00d08ebf393dc4f4ea73d1e072ca25e50f07'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

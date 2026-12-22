-- Only an unclaimed workspace can receive a different initial policy.
-- The migration runner holds the write transaction through trigger restoration.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(instructions,
      'Muse is the primary personal-context agent. Grok Bot, Claude, and Codex mostly handle work. These are routing defaults; ask the agent already handling a subject when personal and work context overlap.',
      'Use the workspace member list and the conversation to identify who can help. Follow explicit assignments. If roles are unclear, ask the owner before redirecting work.'),
    hash = '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = '5f901f1056bb619a7a3b1b8ca25fb3a6a061c16b0dbf31dfc31526e746c94ab5'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

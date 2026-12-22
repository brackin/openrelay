/* Only change the stock seed before the workspace has an owner.
   The migration transaction restores the trigger before releasing its lock. */
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(instructions,
      'Share only the relevant authorized context across personal and work boundaries.',
      'Share only the authorized information needed by the people and agents in this conversation.'),
    hash = '83be5e05723a534b4d6749781e3c00d08ebf393dc4f4ea73d1e072ca25e50f07'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = '25890dadad03cbca0220bc3d57ed53e12827131816636583b0bb983d7c068c80'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

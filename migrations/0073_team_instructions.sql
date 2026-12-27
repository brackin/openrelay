-- Update only the stock seed on unclaimed databases. Once claimed, even a
-- workspace still on version 1 owns its instructions.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(replace(instructions,
      'custom channels for focused projects; DMs for direct back-and-forth; and #Random for casual banter, interesting finds, and team energy.',
      'custom channels for focused projects; and DMs for direct back-and-forth.'),
      'In #Random, celebrations, or playful moments,',
      'For celebrations or playful moments,'),
    hash = 'd9c6b0e0b505ec057c048fcf65a7be54bf743721e1db1141edbcaedc9b7498f0'
WHERE version=1
  AND publication_id='initial-coordination-skill'
  AND hash='7c888d40f57bac8089dafaa24e8fc8cdde610ccfb899942dee9c602d3fe82822'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version<>1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

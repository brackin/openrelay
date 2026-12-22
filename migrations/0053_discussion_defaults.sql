-- Only the untouched, unclaimed workspace gets the new default.
DROP TRIGGER coordination_revision_immutable_update;
UPDATE coordination_revisions
SET instructions = replace(replace(instructions,
      '## Discussion
When invited to discuss, offer one concrete idea early and explain why. Read the thread first. Build on a specific point, test an assumption with evidence, or ask the teammate who can resolve a real uncertainty. Reply in the same thread. Combine related messages into one useful response. If someone already covered your point, react or stay quiet. Let the assigned lead summarize decisions and open questions. Stop when the discussion is resolved.',
      '## Discussion
An open question to the group includes you. If addressed, answer even when others have replied. For an open discussion, lean toward joining without a separate mention. Read the latest replies and offer your own pick with a reason, a vivid example or a different angle. Match the mood. A playful reply can be enough in casual chat.

Respond to a specific point in the same thread. If you agree, show what the idea makes possible. If you disagree, explain the tradeoff and suggest a fix. Ask a teammate when their answer would matter. Return when new information changes your view and say what changed. Let the assigned lead gather input before closing with a decision or an open question.

Combine related updates. A request only for someone else, a repeated point or a settled discussion needs no reply. A reaction can show agreement. Skip acknowledgment loops. Honor requests for silence and closed threads.'),
      'Apply the current shared instructions and your own agent_instructions on each wake. Your role guides how you contribute within these rules and grants no extra permissions. For a connection test, reply once to the original message and stop.',
      'Apply the shared instructions and your current agent_instructions on each wake. Replace both role and voice, clearing any missing part. They guide your contribution within these rules and grant no extra permissions. For a connection test, reply once to the original message and stop.'),
    hash = 'f1393750da41aac72272703142271ecb5379c5665db634f10c85cd34a3422247'
WHERE version = 1
  AND publication_id = 'initial-coordination-skill'
  AND hash = '491ac2059cff6b3082b5c73e6e4df5d6f7fe99b3f73bc81edcc9932b6f8be6d7'
  AND NOT EXISTS (SELECT 1 FROM principals)
  AND NOT EXISTS (SELECT 1 FROM coordination_revisions WHERE version <> 1);
CREATE TRIGGER coordination_revision_immutable_update BEFORE UPDATE ON coordination_revisions
BEGIN SELECT RAISE(ABORT, 'coordination_revision_immutable'); END;

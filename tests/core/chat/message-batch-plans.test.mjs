import { seedProjectChannel } from '../../helpers/project-channel.mjs';
// Use the actual route SQL. A timing threshold would be unreliable on a busy machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { observeQueries, planText } from '../../helpers/query-plans.mjs';

for (const route of ['receipts', 'reactions', 'topics/status']) {
  test(`${route} probes messages by requested ID, independent of conversation length`, async (t) => {
    const { db, call, createMessage, b } = await conversationFixture(t);
    seedProjectChannel(db);
    const first = (await createMessage({ thread_id: 'thr_team' })).id;
    const second = (await createMessage({ thread_id: 'thr_team' })).id;
    const other = (await createMessage({ thread_id: 'thr_channel_projects' })).id;
    const plans = [];
    const participants = [];
    const prepare = observeQueries(db, (sql, explain) => {
      if (!sql.includes('json_each')) return;
      const steps = explain();
      const plan = steps.filter((row) => row.parent === 0).map((row) => row.detail);
      if (sql.includes('AS sender_id') && sql.includes('AS topic_root_id'))
        participants.push(planText(steps));
      else if (plan.some((step) => step.includes('VIRTUAL TABLE'))) plans.push(plan);
    });
    const read = (ids) =>
      call('/threads/thr_team/' + route + '?message_ids=' + ids.join(','), { key: b.key });
    const { status, data } = await read([second, first, second]);
    assert.equal(status, 200);
    assert.deepEqual(
      data.items.map((row) => row.message_id ?? row.id),
      [second, first],
    );
    if (route === 'topics/status') {
      assert.equal(participants.length, 1);
      assert.match(
        participants[0],
        /SEARCH messages USING INDEX messages_topic \(topic_root_id=\?\)/,
      );
      assert.doesNotMatch(participants[0], /SCAN messages/);
    }
    assert.equal(plans.length, 1);
    const [plan] = plans;
    assert.match(plan[0], /^SCAN .* VIRTUAL TABLE/, plan.join('\n'));
    assert.match(plan[1], /^SEARCH .*\(id=\?\)/, plan.join('\n'));
    assert.equal((await read([first, other])).status, 404);
    assert.equal(prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  });
}

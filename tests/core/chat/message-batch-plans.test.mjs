// Use the actual route SQL. A timing threshold would be unreliable on a busy machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

for (const route of ['receipts', 'reactions', 'topics/status']) {
  test(`${route} probes messages by requested ID, independent of conversation length`, async (t) => {
    const { db, call, send, b } = await conversationFixture(t);
    const first = (await send({ thread_id: 'thr_team' })).data.message.id;
    const second = (await send({ thread_id: 'thr_team' })).data.message.id;
    const other = (await send({ thread_id: 'thr_random' })).data.message.id;
    const prepare = db.prepare.bind(db);
    const plans = [];
    const participants = [];
    db.prepare = (sql) => {
      if (sql.includes('json_each')) {
        const steps = prepare('EXPLAIN QUERY PLAN ' + sql).all();
        const plan = steps.filter((row) => row.parent === 0).map((row) => row.detail);
        if (sql.includes('AS sender_id') && sql.includes('AS topic_root_id'))
          participants.push(steps.map((row) => row.detail).join('\n'));
        else if (plan.some((step) => step.includes('VIRTUAL TABLE'))) plans.push(plan);
      }
      return prepare(sql);
    };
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

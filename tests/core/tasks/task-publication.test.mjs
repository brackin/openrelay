import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('a quiet task write looks up both the exact key and suffixes by sender and key', async (t) => {
  const { db, call } = await conversationFixture(t);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => {
    if (sql.includes('FROM messages') && sql.includes('idempotency_key'))
      plans.push(
        ...prepare('EXPLAIN QUERY PLAN ' + sql)
          .all()
          .map((row) => row.detail),
      );
    return prepare(sql);
  };
  const { status, data } = await call('/tasks', {
    body: { title: 'Check schedule', idempotency_key: 'quiet' },
  });
  assert.equal(status, 201);
  assert.equal(data.message, undefined);
  const plan = plans.join('\n');
  assert.match(plan, /\(sender_id=\? AND idempotency_key=\?\)/);
  assert.match(plan, /\(sender_id=\? AND idempotency_key>\? AND idempotency_key<\?\)/);
  assert.doesNotMatch(plan, /SCAN messages|\(sender_id=\?\)/);
});

test('replay returns the first readable message and signals only pending deliveries in publication order', async (t) => {
  const { db, env, call, send, a, b, c, owner } = await conversationFixture(t);
  const body = { title: 'Check schedule', available_to_agents: true, idempotency_key: 'offer' };
  const created = await call('/tasks', { body });
  assert.equal(created.status, 201);
  const { id } = db
    .prepare('SELECT id FROM workspace_task_operations WHERE task_id=?')
    .get(created.data.task.id);
  const key = 'task:' + id;
  const [first, second] = [b, c].sort((x, y) => x.id.localeCompare(y.id));
  const post = async (suffix, to, sender = a) => {
    const result = await send({ to: [to.id] }, { key: sender.key, idempotencyKey: key + suffix });
    assert.equal(result.status, 201);
    return result.data.message;
  };
  // The other sender's matching keys are in a conversation the requester can read.
  await post('', a, b);
  await post(':attention', a, b);
  for (const suffix of ['!', '/', '0', '9', ';', ';extra', 'A']) await post(suffix, b);
  // The bare colon sorts before the offer keys but was sent later. The primary was sent last.
  await post(':', second);
  await post(':attention', first);
  const quiet = await post(':quiet', first);
  db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.seq);
  const primary = await post('', owner);
  const notified = [];
  env.AGENT_EVENTS = { notify: (recipients) => notified.push(...recipients) };
  const replay = async (message, recipients) => {
    notified.length = 0;
    const { status, data } = await call('/tasks', { body });
    assert.equal(status, 200);
    assert.equal(data.replayed, true);
    assert.equal(data.message.id, message.id);
    assert.deepEqual(notified, recipients);
  };
  await replay(primary, [owner.id, first.id, second.id, second.id, first.id]);

  // Losing the primary conversation leaves the original offer readable, even after its ACK.
  db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').run(
    primary.thread_id,
    a.id,
  );
  const offer = created.data.message;
  const ack = await call('/messages/' + offer.id + '/ack', { method: 'POST', key: first.key });
  assert.equal(ack.status, 200);
  await replay(offer, [second.id, second.id, first.id]);
});

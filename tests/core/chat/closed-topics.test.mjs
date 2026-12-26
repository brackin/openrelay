import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const setClosed = (f, root, closed, who = f.owner) =>
  f.call('/topics/' + root.id + '/closed', { key: who.key, method: 'PUT', body: { closed } });
const pending = (f, who) =>
  f.db
    .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id=? AND acked_at IS NULL')
    .get(who.id).n;

test('only the owner closes a thread; it then refuses replies and lets its agents go', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('viewer', 'human');
  const root = (await f.send({ to: [f.b.id, f.c.id], content: 'Can someone check the fares?' }))
    .data.message;
  const answer = { reply_to: root.id, content: 'On it' };
  const reply = (await f.send(answer, { key: f.b.key, idempotencyKey: 'grok-on-it' })).data.message;
  assert.equal(pending(f, f.c), 2, 'the root and the reply wait for Codex');
  for (const who of [f.a, f.b, human])
    assert.equal((await setClosed(f, root, true, who)).status, 403, 'only the owner closes');

  const closed = await setClosed(f, root, true);
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(closed.data.closed, true);
  assert.match(closed.data.closed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    (await setClosed(f, root, true)).data.closed_at,
    closed.data.closed_at,
    'closing again changes nothing',
  );
  assert.equal(pending(f, f.c), 0, 'no agent is left to carry on the thread');
  assert.equal(pending(f, f.a), 0);
  assert.equal(
    (await f.call('/inbox?attention_only=1', { key: f.c.key })).data.items.length,
    0,
    'the thread leaves agent inboxes',
  );

  const refused = await f.send({ reply_to: reply.id, content: 'One more thing' }, { key: f.c.key });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'thread_closed');
  assert.equal(
    (await f.send({ reply_to: root.id, content: 'Me too' }, { key: f.owner.key })).status,
    409,
    'nobody replies until it is reopened',
  );
  const replay = await f.send(answer, { key: f.b.key, idempotencyKey: 'grok-on-it' });
  assert.equal(replay.data.replayed, true, 'a retried reply from before closing still answers');
  assert.equal(
    (await f.send({ thread_id: root.thread_id, content: 'A new question' }, { key: f.c.key }))
      .status,
    201,
    'the conversation itself stays open',
  );

  const topic = (await f.call('/topics/' + root.id, { key: f.c.key })).data;
  assert.equal(topic.closed_at, closed.data.closed_at);
  const caughtUp = (await f.call('/topics/' + root.id + '/catch-up', { key: f.c.key })).data;
  assert.equal(caughtUp.topic.closed_at, closed.data.closed_at);
  const status = (
    await f.call(`/threads/${root.thread_id}/topics/status?message_ids=${root.id}`, {
      key: f.owner.key,
    })
  ).data.items[0];
  assert.equal(status.closed_at, closed.data.closed_at);
  const listed = (await f.call(`/threads/${root.thread_id}/topics`, { key: f.c.key })).data.items;
  assert.equal(listed.find((item) => item.id === root.id).closed_at, closed.data.closed_at);

  const reopened = await setClosed(f, root, false);
  assert.deepEqual(reopened.data, { topic_root_id: root.id, closed: false, closed_at: null });
  assert.equal('closed_at' in (await f.call('/topics/' + root.id, { key: f.c.key })).data, false);
  await expectStatus(201, f.send({ reply_to: root.id, content: 'Back again' }, { key: f.c.key }));
  assert.equal(
    pending(f, f.b),
    2,
    'settled deliveries stay settled; the new question and the new reply arrive as usual',
  );
});

test('closing settles pending agent deliveries even after disabling or archiving their recipients', async (t) => {
  const f = await conversationFixture(t);
  const human = await f.identity('viewer', 'human');
  const root = (await f.send({ to: [f.owner.id, human.id, f.b.id, f.c.id] })).data.message;
  const reply = (await f.send({ reply_to: root.id }, f.owner)).data.message;
  const other = (await f.send({ thread_id: root.thread_id })).data.message;
  const ack = await f.call('/messages/' + root.id + '/ack', { key: f.b.key, body: {} });
  assert.equal(ack.status, 200);
  f.db.prepare('UPDATE principals SET active=0 WHERE id IN (?,?)').run(f.b.id, f.c.id);
  f.db.prepare("UPDATE principals SET archived_at=datetime('now') WHERE id=?").run(f.c.id);
  const delivery = f.db.prepare(
    'SELECT acked_at,settled FROM deliveries WHERE message_seq=? AND recipient_id=?',
  );
  const state = (message, who) => ({ ...delivery.get(message.seq, who.id) });
  await expectStatus(200, setClosed(f, root, true));
  assert.deepEqual(state(root, f.b), { acked_at: ack.data.acked_at, settled: 0 });
  for (const [message, who] of [
    [root, f.c],
    [reply, f.a],
    [reply, f.b],
    [reply, f.c],
  ]) {
    const { settled, acked_at } = state(message, who);
    assert.equal(settled, 1);
    assert.ok(Number.isFinite(Date.parse(acked_at)));
  }
  for (const [message, who] of [
    [root, f.owner],
    [root, human],
    [reply, human],
    [other, f.b],
    [other, f.c],
  ])
    assert.deepEqual(state(message, who), { acked_at: null, settled: 0 });
});

test('closing looks up deliveries by message without probing every agent', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ thread_id: 'thr_team' }, f.owner)).data.message;
  const prepare = f.db.prepare.bind(f.db);
  const plan = [];
  f.db.prepare = (sql) => {
    if (/UPDATE deliveries/i.test(sql))
      plan.push(
        ...prepare('EXPLAIN QUERY PLAN ' + sql)
          .all()
          .map((row) => row.detail),
      );
    return prepare(sql);
  };
  await expectStatus(200, setClosed(f, root, true));
  assert.match(plan.join('\n'), /SEARCH deliveries .*\(message_seq=\?\)/);
  assert.match(plan.join('\n'), /SEARCH principals .*\(id=\?\)/);
});

test('closing takes a thread root and a boolean', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id] })).data.message;
  const reply = (await f.send({ reply_to: root.id, content: 'Reply' }, { key: f.b.key })).data
    .message;
  assert.equal((await setClosed(f, reply, true)).status, 404, 'a reply is not a thread');
  await expectStatus(404, setClosed(f, { id: 'msg_missing' }, true));
  for (const body of [{}, { closed: 'yes' }, { closed: 1 }])
    await expectStatus(
      400,
      f.call('/topics/' + root.id + '/closed', {
        key: f.owner.key,
        method: 'PUT',
        body,
      }),
    );
  await expectStatus(
    404,
    f.call('/topics/' + root.id + '/closed', { key: f.owner.key, method: 'DELETE' }),
  );
});

test('closing settles deliveries without counting as agent activity, and open tabs notice it', async (t) => {
  const f = await conversationFixture(t);
  const cookie = await f.session();
  const cursor = async () =>
    (await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } })).data
      .closed_topics;
  const lastAck = async () =>
    (await f.call('/agents/receiving', { key: f.owner.key })).data.items.map(
      ({ last_ack_at }) => last_ack_at,
    );
  const root = (await f.send({ thread_id: 'thr_team' }, f.owner)).data.message;
  const open = await cursor();
  const close = (closed) =>
    f.call(`/topics/${root.id}/closed`, { method: 'PUT', key: f.owner.key, body: { closed } });
  assert.equal((await close(true)).status, 200);
  assert.deepEqual((await f.call('/inbox')).data.items, []);
  assert.deepEqual(await lastAck(), [null, null, null]);
  assert.notEqual(await cursor(), open);
  await close(false);
  assert.equal(await cursor(), open);
});

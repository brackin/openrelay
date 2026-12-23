import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

async function presence(f, principal = f.a) {
  const result = await f.call('/agents/presence', { key: f.owner.key });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.items.find((item) => item.id === principal.id);
}

test('presence requires a human identity and preserves enabled versus disabled agent state', async (t) => {
  const f = await conversationFixture(t),
    viewer = await f.identity('viewer', 'human');
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.c.id);
  for (const key of [null, 'invalid-key'])
    assert.equal((await f.call('/agents/presence', { key })).status, 401);
  const denied = await f.call('/agents/presence', { key: f.a.key });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, 'human_required');
  for (const key of [f.owner.key, viewer.key]) {
    const result = await f.call('/agents/presence', { key });
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.data.items.map((item) => item.id).sort(),
      [f.a.id, f.b.id, f.c.id].sort(),
    );
    assert.ok(result.data.items.every((item) => item.last_active_at === null));
    assert.equal(result.data.items.find((item) => item.id === f.a.id).active, 1);
    const disabled = result.data.items.find((item) => item.id === f.c.id);
    assert.equal(disabled.active, 0);
    assert.equal(disabled.notification.state, 'disabled');
  }
});

test('inbox checks, fetched context and read receipts do not establish activity', async (t) => {
  const f = await conversationFixture(t);
  assert.deepEqual((await f.call('/inbox')).data.items, []);
  assert.equal((await f.call('/probe')).data.pending, false);
  let current = await presence(f);
  assert.ok(current.last_checked_at, 'checks remain visible as diagnostics');
  assert.equal(current.last_active_at, null);

  const sent = await f.send(
    { thread_id: 'thr_team', content: 'Context for Muse' },
    { key: f.b.key },
  );
  assert.equal(sent.status, 201);
  const message = sent.data.message;
  for (const path of [
    '/team?metadata_only=1',
    '/threads/thr_team?metadata_only=1',
    '/threads/thr_team/topics/status?message_ids=' + message.id,
    '/messages/' + message.id + '/receipts',
    '/messages/' + message.id,
    '/topics/' + message.id,
    '/inbox',
  ]) {
    assert.equal((await f.call(path)).status, 200, path);
    assert.equal((await presence(f)).last_active_at, null, path);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_reads WHERE principal_id=?').get(f.a.id).n,
    1,
  );
  assert.equal(
    f.db
      .prepare('SELECT acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
      .get(f.a.id, message.seq).acked_at,
    null,
  );
  current = await presence(f);
  assert.equal(current.notification.state, 'unsupported');
  assert.equal(current.last_active_at, null);
});

test('sending, acknowledging and adding or removing reactions contribute their latest action time', async (t) => {
  const f = await conversationFixture(t);
  const incoming = (await f.send({ thread_id: 'thr_team' }, { key: f.b.key })).data.message;
  assert.equal((await presence(f, f.b)).last_active_at, incoming.created_at);
  assert.equal((await presence(f)).last_active_at, null);
  assert.equal((await f.call('/messages/' + incoming.id + '/ack', { body: {} })).status, 200);
  const ack =
    f.db
      .prepare('SELECT acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
      .get(f.a.id, incoming.seq) ?? null;
  assert.ok(ack.acked_at);
  assert.equal((await presence(f)).last_active_at, ack.acked_at);
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run('2000-01-01T00:00:00.000Z', f.a.id, incoming.seq);

  for (const [method, action] of [
    ['PUT', 'added'],
    ['DELETE', 'removed'],
  ]) {
    const result = await f.call('/messages/' + incoming.id + '/reactions', {
      method,
      body: { emoji: '👍' },
    });
    assert.equal(result.status, 200);
    const event =
      f.db
        .prepare(
          'SELECT action,created_at FROM reaction_events WHERE principal_id=? ORDER BY seq DESC LIMIT 1',
        )
        .get(f.a.id) ?? null;
    assert.equal(event.action, action);
    assert.equal((await presence(f)).last_active_at, event.created_at);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE principal_id=?').get(f.a.id).n,
    0,
  );
  const latestReaction = (await presence(f)).last_active_at;
  const laterAck = new Date(Date.parse(latestReaction) + 1000).toISOString();
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run(laterAck, f.a.id, incoming.seq);
  assert.equal(
    (await presence(f)).last_active_at,
    laterAck,
    'choose the latest source, not a preferred action type',
  );
  const outgoing = (await f.send({ thread_id: 'thr_team', content: 'I handled it' })).data.message;
  const laterSend = new Date(Date.parse(laterAck) + 1000).toISOString();
  f.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(laterSend, outgoing.id);
  assert.equal((await presence(f)).last_active_at, laterSend);
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.a.id);
  const disabled = await presence(f);
  assert.equal(disabled.active, 0);
  assert.equal(
    disabled.last_active_at,
    laterSend,
    'disabling an agent preserves its historical activity',
  );
});

test('reading presence does not alter identities, delivery state, receiver configuration or receipts', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ thread_id: 'thr_team' });
  await f.call('/inbox', { key: f.b.key });
  await f.call('/channels', { key: f.owner.key });
  async function snapshot() {
    const tables = f.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    const contents = {};
    for (const { name } of tables)
      contents[name] = f.db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all();
    return contents;
  }
  const before = await snapshot();
  await presence(f);
  await presence(f);
  assert.deepEqual(await snapshot(), before);
});

test('agents can share the same oldest pending message and acknowledge it independently', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.send({ to: [f.a.id, f.b.id] }, { key: f.owner.key });
  assert.equal(first.status, 201);
  const read = async () => {
    const { data } = await f.call('/agents/receiving', { key: f.owner.key });
    return new Map(data.items.map((agent) => [agent.id, agent.oldest_pending?.id]));
  };
  const id = first.data.message.id;
  const before = await read();
  assert.equal(before.get(f.a.id), id);
  assert.equal(before.get(f.b.id), id);
  const ack = await f.call('/messages/' + id + '/ack', { method: 'POST', key: f.a.key });
  assert.equal(ack.status, 200);
  const after = await read();
  assert.equal(after.get(f.a.id), undefined);
  assert.equal(after.get(f.b.id), id);
});

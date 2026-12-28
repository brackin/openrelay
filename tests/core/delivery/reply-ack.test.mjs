import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const ack = 'X-OpenRelay-Ack-Input';
const fence = 'X-OpenRelay-Receiver';
const input = 'X-OpenRelay-Input';
const turn = 'X-OpenRelay-Turn';
const key = 'Idempotency-Key';

async function fixture(t) {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ to: [f.a.id] }, f.owner);
  const attempt = crypto.randomUUID();
  const picked = await f.call('/receiver/next', { body: { holder: crypto.randomUUID(), attempt } });
  assert.equal(picked.data.state, 'claimed');
  const headers = {
    [key]: 'native-reply-' + message.id,
    [fence]: picked.data.fence,
    [turn]: attempt,
    [input]: message.id,
    [ack]: message.id,
  };
  const body = {
    thread_id: message.thread_id,
    reply_to: message.id,
    type: 'text',
    content: 'Done',
    notify: 'reply',
  };
  const send = (overrides = {}, changes = {}) => {
    const next = { ...headers, ...overrides };
    for (const [name, value] of Object.entries(next)) if (value === null) delete next[name];
    return f.call('/messages', { headers: next, body: { ...body, ...changes } });
  };
  const state = () =>
    f.db
      .prepare(
        'SELECT d.acked_at,t.reply_id FROM deliveries d JOIN delivery_turns t USING(recipient_id,message_seq) WHERE d.message_seq=? AND d.recipient_id=?',
      )
      .get(message.seq, f.a.id);
  const notices = [];
  f.env.RECEIVER_WAIT = {
    notify(id) {
      notices.push({ id, inTransaction: f.db.isTransaction, ...state() });
    },
  };
  return { ...f, message, send, state, notices };
}

test('simultaneous native replies commit one answer with its ACK and return the same confirmation', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all([f.send(), f.send()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 201]);
  const { reply_id, acked_at } = f.state();
  assert.ok(acked_at);
  for (const { data } of results) {
    assert.equal(data.acknowledged_input, f.message.id);
    assert.equal(data.message.id, reply_id);
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) n FROM messages WHERE reply_to=?').get(f.message.id).n,
    1,
  );
  assert.ok(f.notices.length);
  for (const notice of f.notices)
    assert.deepEqual(notice, { id: f.a.id, inTransaction: false, reply_id, acked_at });
  const ordinary = await f.send({ [ack]: null });
  assert.equal(ordinary.status, 200);
  assert.equal(Object.hasOwn(ordinary.data, 'acknowledged_input'), false);
  assert.equal(f.state().acked_at, acked_at);
});

test('only an exact replay of the saved answer by its turn can add an ACK', async (t) => {
  const f = await fixture(t);
  const saved = await f.send({ [ack]: null });
  assert.equal(saved.status, 201);
  assert.equal(Object.hasOwn(saved.data, 'acknowledged_input'), false);
  assert.equal(f.state().reply_id, saved.data.message.id);
  for (const changed of [
    f.send({}, { content: 'Different' }),
    f.send({ [turn]: crypto.randomUUID() }),
    f.send({ [fence]: 'stale' }),
    f.send({ [key]: 'different-key' }),
  ])
    assert.equal((await changed).status, 409);
  assert.equal(f.state().acked_at, null);
  assert.deepEqual(f.notices, []);
  const replay = await f.send();
  assert.equal(replay.status, 200);
  assert.equal(replay.data.acknowledged_input, f.message.id);
  assert.equal(replay.data.message.id, saved.data.message.id);
  assert.ok(f.state().acked_at);
});

test('a missing or mismatched native proof never commits a reply or clears the delivery', async (t) => {
  const f = await fixture(t);
  const other = await f.createMessage({ to: [f.a.id] }, f.owner);
  const invalid = [
    [{ [ack]: other.id }],
    [{ [input]: other.id }],
    [{ [turn]: crypto.randomUUID() }],
    [{ [fence]: 'stale' }],
    [{ [fence]: null }],
    [{ [turn]: null }],
    [{ [input]: null }],
    [{ [key]: 'another-key' }],
    [{ 'If-Match': '1' }],
    [{}, { input_id: other.id }],
    [{}, { reply_to: other.id }],
    [{}, { reply_to: undefined, notify: undefined }],
  ];
  for (const [headers, body] of invalid) {
    const response = await f.send(headers, body);
    assert.ok(
      [400, 409].includes(response.status),
      JSON.stringify({ headers, body, status: response.status }),
    );
  }
  assert.equal(f.state().reply_id, null);
  assert.equal(f.state().acked_at, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(f.a.id).n, 0);
  assert.deepEqual(f.notices, []);
});

test('an edit to the pending input invalidates confirmation of the older answer', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send({ [ack]: null })).status, 201);
  await f.expectCall(200, '/messages/' + f.message.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { content: 'Updated question' },
  });
  assert.equal((await f.send()).status, 409);
  assert.equal(f.state().acked_at, null);
  assert.deepEqual(f.notices, []);
});

test('an ACK failure rolls back the answer, its delivery and turn binding before retry', async (t) => {
  const f = await fixture(t);
  f.db.exec(
    "CREATE TEMP TRIGGER fail_ack BEFORE UPDATE OF acked_at ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture ACK failed'); END",
  );
  assert.equal((await f.send()).status, 503);
  assert.equal(f.state().acked_at, null);
  assert.equal(f.state().reply_id, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(f.a.id).n, 0);
  assert.deepEqual(f.notices, []);
  f.db.exec('DROP TRIGGER fail_ack');
  assert.equal((await f.send()).status, 201);
  assert.ok(f.state().acked_at);
});

test('recovery can adopt an exact native answer from a listener that did not bind it', async (t) => {
  const f = await fixture(t);
  const old = await f.send({ [turn]: null, [input]: null, [ack]: null });
  assert.equal(old.status, 201);
  assert.equal(f.state().reply_id, null);
  assert.equal((await f.send({}, { content: 'A different draft' })).status, 409);
  assert.equal(f.state().acked_at, null);
  const recovered = await f.send();
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.acknowledged_input, f.message.id);
  assert.equal(f.state().reply_id, old.data.message.id);
  assert.ok(f.state().acked_at);
});

test('a saved draft cannot confirm a reply that was replaced after sending', async (t) => {
  const f = await fixture(t);
  const saved = await f.send({ [ack]: null });
  await f.expectCall(200, '/messages/' + saved.data.message.id, {
    method: 'PATCH',
    body: { content: 'Replacement' },
  });
  assert.equal((await f.send()).status, 409);
  assert.equal(f.state().acked_at, null);
  assert.deepEqual(f.notices, []);
  // Replaying the same request without an ACK still returns the current message.
  const ordinary = await f.send({ [ack]: null });
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.data.message.content, 'Replacement');
});

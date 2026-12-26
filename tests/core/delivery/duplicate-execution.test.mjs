import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';

const claim = async (f, message, agent, attempt, action = 'claim') => {
  const response = await f.call('/receiver/claim', {
    key: agent.key,
    body: {
      attempt,
      action,
      messages: [{ message_id: message.id, revision: message.revision ?? 0 }],
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data.items[0].state;
};
const sendReply = (f, message, agent, attempt) =>
  f.call('/messages', {
    key: agent.key,
    headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-OpenRelay-Turn': attempt },
    body: {
      thread_id: message.thread_id,
      reply_to: message.id,
      type: 'text',
      content: 'One answer',
    },
  });
test('claiming twice starts only one worker per recipient, even if the job UUID is copied', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const attempt = crypto.randomUUID();
  for (const agent of [f.a, f.b]) {
    const results = await Promise.all(
      [attempt, attempt, crypto.randomUUID()].map((id) => claim(f, message, agent, id)),
    );
    assert.deepEqual(results.sort(), ['busy', 'busy', 'claimed']);
    const replies = await Promise.all([1, 2].map(() => sendReply(f, message, agent, attempt)));
    assert.deepEqual(replies.map((x) => x.status).sort(), [201, 409]);
    const other = crypto.randomUUID();
    assert.equal(await claim(f, message, agent, other), 'replied');
    assert.equal(await claim(f, message, agent, other, 'confirm'), 'handled');
    assert.equal(await claim(f, message, agent, attempt, 'resume'), 'handled');
  }
  assert.equal(
    f.db.prepare('SELECT COUNT(*) n FROM messages WHERE reply_to=?').get(message.id).n,
    2,
  );
});
test('an edit fences both the original reply and ACK, including MCP', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const turn = crypto.randomUUID();
  const result = await mcpCall(f, f.a.key, 'claim_delivery', {
    attempt: turn,
    messages: [{ message_id: message.id, revision: 0 }],
  });
  assert.match(JSON.stringify(result), /claimed/);
  const edit = await f.call('/messages/' + message.id, {
    method: 'PATCH',
    key: f.owner.key,
    body: { content: 'Changed question' },
  });
  assert.equal(edit.status, 200);
  assert.equal((await sendReply(f, message, f.a, turn)).status, 409);
  const ack = await mcpCall(f, f.a.key, 'acknowledge_message', {
    attempt: turn,
    message_id: message.id,
  });
  assert.match(JSON.stringify(ack), /delivery_changed/);
  const [pending] = (await f.call('/inbox')).data.items;
  assert.ok(pending.revision > 0);
  assert.equal(await claim(f, pending, f.a, turn, 'resume'), 'changed');
});
test('old edits, closures, questions and account changes cannot undo later changes', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const write = (path, method, body, key, revision) =>
    f.call(path, {
      method,
      key: f.owner.key,
      body,
      headers: {
        'Idempotency-Key': key,
        ...(revision === undefined ? {} : { 'If-Match': String(revision) }),
      },
    });
  const topic = '/topics/' + message.id;
  const edit = () => write('/messages/' + message.id, 'PATCH', { content: 'Correction' }, 'edit');
  assert.equal((await edit()).status, 200);
  assert.equal(
    (await write('/messages/' + message.id, 'PATCH', { content: 'Newer' }, 'new')).status,
    200,
  );
  assert.equal((await edit()).status, 409);
  const close = () => write(topic + '/closed', 'PUT', { closed: true }, 'close', 0);
  assert.equal((await close()).status, 200);
  assert.equal((await write(topic + '/closed', 'PUT', { closed: false }, 'open', 1)).status, 200);
  const ask = (agent) =>
    f.call(topic + '/owner-question', {
      key: agent.key,
      method: 'PUT',
      body: { question: 'For ' + agent.id },
      headers: { 'If-Match': '0' },
    });
  assert.deepEqual(
    (await Promise.all([ask(f.a), ask(f.b)])).map((r) => r.status).sort(),
    [200, 409],
  );
  assert.equal((await close()).status, 409);
  assert.equal((await write(topic + '/closed', 'PUT', { closed: true }, 'stale', 0)).status, 409);
  assert.equal((await f.call('/owner-questions', f.owner)).data.items.length, 1);
  const path = '/principals/' + f.a.id;
  assert.equal((await write(path, 'PATCH', { active: false }, 'disable', 0)).status, 200);
  assert.equal((await write(path, 'PATCH', { active: true }, 'restore', 1)).status, 200);
  assert.equal((await write(path, 'PATCH', { active: false }, 'disable', 0)).status, 409);
  assert.equal((await write(path, 'PATCH', { active: false }, 'old', 0)).status, 409);
  assert.equal(f.db.prepare('SELECT active FROM principals WHERE id=?').get(f.a.id).active, 1);
});
test('duplicate group creation replays the same group and a changed request conflicts', async (t) => {
  const f = await conversationFixture(t);
  const group = (title) =>
    f.call('/threads', {
      body: { title, members: [f.b.id] },
      headers: { 'Idempotency-Key': 'same-group' },
    });
  const [one, two] = await Promise.all([group('Test'), group('Test')]);
  assert.equal(one.status, 201);
  assert.equal(two.data.thread.id, one.data.thread.id);
  assert.equal((await group('Other')).status, 409);
});

test('a managed inbox is scoped to claimed deliveries and older workers cannot clear a newer status', async (t) => {
  const f = await conversationFixture(t);
  const one = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const two = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const left = crypto.randomUUID(),
    right = crypto.randomUUID();
  assert.equal(await claim(f, one, f.a, left), 'claimed');
  assert.equal(await claim(f, two, f.a, right), 'claimed');
  const headers = { 'X-OpenRelay-Turn': right };
  const page = await f.call('/inbox?attention_only=1&compact=1', { headers });
  assert.deepEqual(
    page.data.items.map((m) => m.id),
    [two.id],
  );
  const status = (attempt, text) =>
    f.call('/me/working', {
      method: 'PUT',
      headers: { 'X-OpenRelay-Turn': attempt },
      body: { text },
    });
  assert.equal((await status(left, 'First')).status, 200);
  assert.equal((await status(right, 'Second')).status, 200);
  assert.equal((await status(left, '')).status, 409);
  assert.equal(
    f.db.prepare('SELECT text FROM agent_working_status WHERE principal_id=?').get(f.a.id).text,
    'Second',
  );
});
test('a second administration request cannot issue an extra credential, and failed writes leave no receipt', async (t) => {
  const f = await conversationFixture(t);
  const create = (label) =>
    f.call('/tokens', {
      key: f.owner.key,
      body: { label },
      headers: { 'Idempotency-Key': 'one-token' },
    });
  assert.equal((await create('')).status, 400);
  const results = await Promise.all([create('Device'), create('Device')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM tokens WHERE label='Device'").get().n, 1);
  assert.equal(results.find((r) => r.status === 409).data.error.code, 'operation_applied');
});

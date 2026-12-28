import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall, origin } from '../../helpers/conversation-api.mjs';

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
test('only the reserving worker can resume, release or settle an unanswered input', async (t) => {
  const f = await conversationFixture(t);
  const input = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const worker = crypto.randomUUID(),
    other = crypto.randomUUID();
  const act = (who, action) => claim(f, input, f.a, who, action);
  for (const action of ['resume', 'release', 'quiet'])
    assert.equal(await act(worker, action), 'busy');
  assert.equal(await act(worker, 'confirm'), 'changed');
  assert.equal(await act(worker, 'claim'), 'claimed');
  for (const action of ['claim', 'resume', 'release', 'quiet'])
    assert.equal(await act(other, action), 'busy', action);
  assert.equal(await act(worker, 'claim'), 'busy');
  assert.equal(await act(worker, 'confirm'), 'changed');
  assert.equal(await act(worker, 'resume'), 'claimed');
  assert.equal(await act(worker, 'release'), 'released');
  assert.equal(await act(other, 'claim'), 'claimed');
  assert.equal(await act(other, 'quiet'), 'handled');
  assert.deepEqual((await f.call('/inbox')).data.items, []);
  for (const action of ['resume', 'claim', 'release', 'quiet', 'confirm'])
    assert.equal(await act(worker, action), 'handled', action);
});

test('release after an edit requires the original worker and the reviewed revision', async (t) => {
  const f = await conversationFixture(t);
  const input = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const worker = crypto.randomUUID(),
    other = crypto.randomUUID();
  assert.equal(await claim(f, input, f.a, worker), 'claimed');
  await f.expectCall(200, '/messages/' + input.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { content: 'Reviewed correction' },
  });
  const [edited] = (await f.call('/inbox')).data.items;
  assert.ok(edited.revision > 0);
  assert.equal(await claim(f, input, f.a, worker, 'release'), 'changed');
  assert.equal(await claim(f, edited, f.a, other, 'release'), 'changed');
  assert.equal(await claim(f, edited, f.a, worker, 'release'), 'released');
  assert.equal(await claim(f, edited, f.a, other), 'claimed');
  assert.equal((await sendReply(f, edited, f.a, other)).status, 201);
  for (const action of ['resume', 'claim', 'release', 'quiet'])
    assert.equal(await claim(f, edited, f.a, other, action), 'replied', action);
  assert.equal(await claim(f, edited, f.a, worker, 'confirm'), 'handled');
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

test('an unrelated output cannot settle a claim, including a reply excluding the requester', async (t) => {
  const f = await conversationFixture(t);
  const m = await f.createMessage({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const other = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const attempt = crypto.randomUUID();
  assert.equal(await claim(f, m, f.a, attempt), 'claimed');
  for (const destination of [
    { to: [f.b.id] },
    { reply_to: other.id },
    { reply_to: m.id, mentions: [f.b.id] },
  ]) {
    const response = await f.call('/messages', {
      headers: {
        'X-OpenRelay-Turn': attempt,
        'X-OpenRelay-Input': m.id,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: { type: 'text', content: 'Unrelated', ...destination },
    });
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'reply_destination_mismatch');
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM messages').get().n, 2);
  assert.equal(await claim(f, m, f.a, attempt, 'resume'), 'claimed');
  assert.equal((await sendReply(f, m, f.a, attempt)).status, 201);
});

test('manual ACK of an edited claim requires the reviewed revision and fails atomically', async (t) => {
  const f = await conversationFixture(t);
  const m = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const other = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  assert.equal(await claim(f, m, f.a, crypto.randomUUID()), 'claimed');
  await f.expectCall(200, '/messages/' + m.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { content: 'Correction' },
  });
  const body = { message_ids: [other.id, m.id] };
  await f.expectCall(409, '/inbox/ack', { body });
  const page = (await f.call('/inbox')).data.items;
  assert.equal(page.length, 2);
  await f.expectCall(409, '/inbox/ack', { body, headers: { 'If-Match': '0' } });
  const result = await mcpCall(f, f.a.key, 'acknowledge_message', {
    message_id: m.id,
    expected_revision: page[0].revision,
  });
  assert.match(JSON.stringify(result), /acked_at/);
  assert.deepEqual(
    (await f.call('/inbox')).data.items.map((x) => x.id),
    [other.id],
  );
});

test('a changed browser cookie cannot send, retry or advance seen state for another identity', async (t) => {
  const f = await conversationFixture(t);
  const user = await f.identity('other_human', 'human');
  const headers = {
    Cookie: await f.session(),
    Origin: origin,
    'X-OpenRelay-Expected-Principal': f.owner.id,
    'Idempotency-Key': 'attempt',
  };
  const body = { thread_id: 'thr_team', type: 'text', content: 'Draft' };
  await f.expectCall(201, '/messages', { key: null, headers, body });
  headers.Cookie = await f.session(user);
  const message = await f.createMessage({ thread_id: 'thr_team' });
  for (const [path, payload] of [
    ['/messages', body],
    ['/browser/read', { message_ids: [message.id] }],
  ]) {
    const result = await f.call(path, { headers, body: payload, key: null });
    assert.equal(result.status, 409);
    assert.equal(result.data.error.code, 'identity_changed');
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM browser_message_reads').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(user.id).n, 0);
});

test('delivery receipts describe the actual audience and distinguish deliberate broadcasts', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const post = async (body, options) => (await f.send(body, options)).data.delivery;
  assert.equal((await post({ reply_to: root.id })).warning, 'reply_audience_expanded');
  assert.equal((await post({ reply_to: root.id, notify: 'reply' })).recipient_count, 1);
  assert.equal((await post({ reply_to: root.id, notify: 'all' })).warning, undefined);
  await f.expectCall(200, '/principals/' + f.b.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { active: false },
  });
  const input = { thread_id: 'thr_team', content: '@someone help' };
  const options = { idempotencyKey: 'job' };
  assert.deepEqual(await post(input, options), {
    recipient_count: 2,
    inactive_skipped: 1,
    warning: 'implicit_broadcast',
  });
  assert.equal((await post(input, options)).recipient_count, 2);
  const solo = await conversationFixture(t, { onlyOwner: true });
  assert.equal((await solo.send({ thread_id: 'thr_team' })).data.delivery.recipient_count, 0);
});

for (const form of ['to', 'thread_id', 'reply_to']) {
  test('automatic DM budget follows ' + form + ' across alternating workers', async (t) => {
    const f = await conversationFixture(t);
    let input = await f.createMessage({ to: [f.a.id] }, f.b);
    for (let i = 0; i <= 6; i++) {
      const [agent, peer] = i % 2 ? [f.b, f.a] : [f.a, f.b];
      const attempt = crypto.randomUUID();
      const result = await claim(f, input, agent, attempt);
      if (i === 6) {
        assert.equal(result, 'limited');
        break;
      }
      assert.equal(result, 'claimed');
      const target =
        form === 'to'
          ? { to: [peer.id] }
          : form === 'thread_id'
            ? { thread_id: input.thread_id }
            : { reply_to: input.id, notify: 'reply' };
      const headers = { 'Idempotency-Key': crypto.randomUUID(), 'X-OpenRelay-Turn': attempt };
      const send = (key) =>
        f.call('/messages', {
          key: agent.key,
          headers: { ...headers, 'Idempotency-Key': key },
          body: { ...target, type: 'text', content: 'Answer' },
        });
      const key = headers['Idempotency-Key'];
      const [sent, other] = await Promise.all([send(key), send(crypto.randomUUID())]);
      assert.deepEqual([sent.status, other.status], [201, 409]);
      assert.equal((await send(key)).status, 200);
      assert.equal(await claim(f, input, agent, attempt, 'confirm'), 'handled');
      input = sent.data.message;
    }
    assert.equal(f.db.prepare('SELECT COUNT(DISTINCT human_seq) n FROM delivery_turns').get().n, 1);
    const fresh = await f.createMessage({ to: [f.a.id] }, f.b);
    assert.equal(await claim(f, fresh, f.a, crypto.randomUUID()), 'claimed');
  });
}

test('a managed batch must identify the input when more than one DM is in scope', async (t) => {
  const f = await conversationFixture(t);
  const attempt = crypto.randomUUID();
  const inputs = await Promise.all([1, 2].map(() => f.createMessage({ to: [f.a.id] }, f.b)));
  for (const m of inputs) assert.equal(await claim(f, m, f.a, attempt), 'claimed');
  const body = { to: [f.b.id], type: 'text', content: 'An answer' };
  const headers = { 'X-OpenRelay-Turn': attempt, 'Idempotency-Key': crypto.randomUUID() };
  const refused = await f.call('/messages', { key: f.a.key, body, headers });
  assert.equal(refused.data.error?.code, 'ambiguous_input');
  const response = await mcpCall(f, f.a.key, 'send_message', {
    ...body,
    attempt,
    input_id: inputs[0].id,
    idempotency_key: crypto.randomUUID(),
  });
  assert.match(JSON.stringify(response), /replayed/);
  assert.equal(await claim(f, inputs[0], f.a, attempt, 'resume'), 'replied');
  assert.equal(await claim(f, inputs[1], f.a, attempt, 'resume'), 'claimed');
  const unrelated = await f.call('/messages', {
    key: f.a.key,
    body: { ...body, to: [f.owner.id] },
    headers,
  });
  assert.equal(unrelated.status, 201);
});

test('the last human contribution is bounded by the claimed input and its own topic', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const first = await f.createMessage({ reply_to: root.id }, f.b);
  const human = await f.createMessage({ reply_to: first.id }, f.owner);
  await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const second = await f.createMessage({ reply_to: root.id }, f.b);
  const isolated = await f.createMessage({ thread_id: 'thr_team' }, f.b);
  for (const [msg, seed] of [
    [root, root.seq],
    [first, root.seq],
    [second, human.seq],
    [isolated, 0],
  ]) {
    assert.equal(await claim(f, msg, f.a, crypto.randomUUID()), 'claimed');
    assert.equal(
      f.db.prepare('SELECT human_seq FROM delivery_turns WHERE message_seq=?').get(msg.seq)
        .human_seq,
      seed,
    );
  }
});

test('a claim uses sequence order across humans even when timestamps tie and a sender left', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage({ thread_id: 'thr_team' }, f.b);
  const agentOnly = await f.createMessage({ reply_to: root.id }, f.b);
  const person = await f.identity('other_human', 'human');
  f.db
    .prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES('thr_team',?)")
    .run(person.id);
  const owner = await f.createMessage({ reply_to: root.id }, f.owner);
  const human = await f.createMessage({ reply_to: root.id }, person);
  const tail = await f.createMessage({ reply_to: root.id }, f.b);
  await f.createMessage({ reply_to: root.id }, f.owner);
  f.db.prepare("UPDATE messages SET created_at='2026-01-01T00:00:00.000Z'").run();
  f.db
    .prepare("DELETE FROM thread_members WHERE thread_id='thr_team' AND principal_id=?")
    .run(person.id);
  for (const [input, epoch] of [
    [agentOnly, 0],
    [owner, owner.seq],
    [human, human.seq],
    [tail, human.seq],
  ]) {
    assert.equal(await claim(f, input, f.a, crypto.randomUUID()), 'claimed');
    assert.equal(
      f.db.prepare('SELECT human_seq FROM delivery_turns WHERE message_seq=?').get(input.seq)
        .human_seq,
      epoch,
    );
  }
});

test('a human input or fresh topic sets the turn budget without seeking earlier contributors', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const person = await f.identity('topic_author', 'human');
  f.db
    .prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES('thr_team',?)")
    .run(person.id);
  const human = await f.createMessage({ reply_to: root.id }, person);
  const other = await f.createMessage({ thread_id: 'thr_team' }, f.b);
  const tail = await f.createMessage({ reply_to: root.id }, f.b);
  const prepare = f.db.prepare.bind(f.db);
  let histories = 0;
  t.mock.method(f.db, 'prepare', (sql) => {
    if (sql.includes('messages_sender_topic')) histories++;
    return prepare(sql);
  });
  const epoch = prepare('SELECT human_seq FROM delivery_turns WHERE message_seq=?');
  for (const [input, seed] of [
    [human, human.seq],
    [root, root.seq],
    [other, 0],
  ]) {
    assert.equal(await claim(f, input, f.a, crypto.randomUUID()), 'claimed');
    assert.equal(epoch.get(input.seq).human_seq, seed);
    assert.equal(histories, 0);
  }
  assert.equal(await claim(f, tail, f.a, crypto.randomUUID()), 'claimed');
  assert.equal(epoch.get(tail.seq).human_seq, human.seq);
  assert.equal(histories, 1);
});

test('a claim seeks the last reply per human without walking agent-only topic history', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const input = await f.createMessage({ reply_to: root.id }, f.b);
  // Check the executed statement rather than a copy or a machine-specific time limit.
  const prepare = f.db.prepare.bind(f.db),
    queries = [];
  t.mock.method(f.db, 'prepare', (sql) => {
    if (sql.includes('topic_root_id') && sql.includes('principals')) queries.push(sql);
    return prepare(sql);
  });
  assert.equal(await claim(f, input, f.a, crypto.randomUUID()), 'claimed');
  assert.equal(queries.length, 1);
  const plan = prepare('EXPLAIN QUERY PLAN ' + queries[0])
    .all()
    .map((row) => row.detail)
    .join('\n');
  assert.match(
    plan,
    /SEARCH .* USING INDEX messages_sender_topic \(sender_id=\? AND topic_root_id=\? AND (?:rowid|seq)<\?\)/,
  );
  assert.equal(plan.match(/messages_sender_topic/g)?.length, 1, 'one indexed seek per human');
  assert.doesNotMatch(plan, /SCAN m\b|TEMP B-TREE/);
});

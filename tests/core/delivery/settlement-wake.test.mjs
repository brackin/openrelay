import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

function observe(f) {
  const notices = [];
  const streams = [];
  f.env.AGENT_EVENTS = { notify: (recipients) => streams.push(...recipients) };
  f.env.RECEIVER_WAIT = { notify: (id) => notices.push({ id, inTransaction: f.db.isTransaction }) };
  return (...principals) => {
    assert.deepEqual(
      notices.sort((a, b) => a.id.localeCompare(b.id)),
      principals
        .map((p) => p.id)
        .sort()
        .map((id) => ({ id, inTransaction: false })),
    );
    assert.deepEqual(streams, []);
    notices.length = 0;
  };
}

for (const action of ['quiet', 'release', 'confirm']) {
  test('a ' + action + ' claim change wakes its receiver once after commit', async (t) => {
    const f = await conversationFixture(t);
    const a = await f.createMessage({ to: [f.a.id] }, f.owner);
    const b = await f.createMessage({ to: [f.a.id] }, f.owner);
    const attempt = crypto.randomUUID();
    const messages = [a, b].map((m) => ({ message_id: m.id, revision: 0 }));
    const act = (action) => f.call('/receiver/claim', { body: { messages, action, attempt } });
    assert.equal((await act('claim')).status, 200);
    if (action === 'confirm')
      for (const m of [a, b])
        await f.expectCall(201, '/messages', {
          headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-OpenRelay-Turn': attempt },
          body: { type: 'text', content: 'Done', reply_to: m.id },
        });
    const expectWake = observe(f);
    assert.equal((await act(action)).status, 200);
    expectWake(f.a);
    assert.equal((await act(action)).status, 200);
    expectWake();
  });
}

test('topic closure wakes only recipients with newly settled deliveries', async (t) => {
  const f = await conversationFixture(t);
  const root = await f.createMessage(
    { thread_id: 'thr_team', mentions: [f.a.id, f.b.id] },
    f.owner,
  );
  await f.createMessage({ reply_to: root.id, mentions: [f.a.id] }, f.owner);
  await f.expectCall(200, '/messages/' + root.id + '/ack', { key: f.b.key, body: {} });
  const expectWake = observe(f);
  const close = () =>
    f.expectCall(200, '/topics/' + root.id + '/closed', {
      key: f.owner.key,
      method: 'PUT',
      body: { closed: true },
    });
  await close();
  expectWake(f.a);
  await close();
  expectWake();
});

test('accepting a shared offer wakes only agents whose notice was withdrawn', async (t) => {
  const f = await conversationFixture(t);
  const offered = await f.call('/tasks', {
    key: f.owner.key,
    body: { title: 'Review', available_to_agents: true, idempotency_key: 'offer' },
  });
  assert.equal(offered.status, 201);
  const expectWake = observe(f);
  const accept = () =>
    f.expectCall(200, '/tasks/' + offered.data.task.id + '/accept', {
      key: f.b.key,
      body: { expected_revision: 1, idempotency_key: 'accept' },
    });
  await accept();
  expectWake(f.a, f.c);
  await accept();
  expectWake();
});

test('a failed batch drops every queued wake, including on the next write', async (t) => {
  const f = await conversationFixture(t);
  const a = await f.createMessage({ to: [f.a.id] }, f.owner);
  const b = await f.createMessage({ to: [f.a.id] }, f.owner);
  const attempt = crypto.randomUUID();
  const messages = [a, b].map((m) => ({ message_id: m.id, revision: 0 }));
  const act = (action) => f.call('/receiver/claim', { body: { messages, action, attempt } });
  assert.equal((await act('claim')).status, 200);
  const expectWake = observe(f);
  f.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE UPDATE OF acked_at ON deliveries
    WHEN OLD.message_seq=${b.seq} BEGIN SELECT RAISE(ABORT, 'fixture ACK failed'); END`);
  assert.equal((await act('quiet')).status, 503);
  expectWake();
  const resumed = await act('resume');
  assert.deepEqual(
    resumed.data.items.map((m) => m.state),
    ['claimed', 'claimed'],
  );
  expectWake();
});

test('quiet completion immediately gives a parked serial pickup the queued follow-up', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.createMessage({ to: [f.a.id] }, f.owner);
  const later = await f.createMessage({ to: [f.a.id] }, f.owner);
  const ticket = { holder: crypto.randomUUID(), attempt: crypto.randomUUID() };
  const { data } = await f.call('/receiver/next', { body: ticket });
  assert.equal(data.message.id, first.id);
  const headers = { 'X-OpenRelay-Receiver': data.fence };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.env.RECEIVER_WAIT = {
    wait() {
      started.resolve(true);
      return release.promise;
    },
    notify(id) {
      if (id === f.a.id) release.resolve('work');
    },
  };
  const follow = f.call('/receiver/next', {
    headers,
    body: {
      holder: ticket.holder,
      attempt: crypto.randomUUID(),
      active: [first.id],
      serial: true,
      wait_ms: 20000,
    },
  });
  assert.equal(await Promise.race([started.promise, follow]), true);
  await f.expectCall(200, '/receiver/claim', {
    headers,
    body: {
      action: 'quiet',
      attempt: ticket.attempt,
      messages: [{ message_id: first.id, revision: 0 }],
    },
  });
  // A missed signal would otherwise leave the request parked until the timeout.
  release.resolve('closed');
  const result = await follow;
  assert.equal(result.status, 200);
  assert.equal(result.data.message.id, later.id);
});

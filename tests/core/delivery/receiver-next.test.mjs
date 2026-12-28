import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';

const ticket = (holder = crypto.randomUUID()) => ({ holder, attempt: crypto.randomUUID() });
const route = '/receiver/next';
async function next(f, body, fence) {
  const headers = fence ? { 'X-OpenRelay-Receiver': fence } : {};
  const result = await f.call(route, { body, headers });
  assert.equal(result.status, 200);
  return result.data;
}
const count = (db, table) => db.prepare('SELECT count(*) n FROM ' + table).get().n;

test('idle pickup skips quiet deliveries and creates no lease, read or claim', async (t) => {
  const f = await conversationFixture(t);
  const old = await f.createMessage({ to: [f.a.id] }, f.owner);
  f.db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(old.seq);
  await f.expectCall(403, route, { key: f.owner.key, body: ticket() });
  await f.expectCall(400, route, { body: { ...ticket(), wait_ms: 20001 } });
  await f.expectCall(400, route, { body: { ...ticket(), attempt: 'bad' } });
  await f.expectCall(409, route, {
    headers: { 'X-OpenRelay-Expected-Principal': f.b.id },
    body: ticket(),
  });
  assert.equal((await next(f, ticket())).state, 'idle');
  for (const name of ['receiver_leases', 'message_reads', 'delivery_turns'])
    assert.equal(count(f.db, name), 0);
  f.db.prepare('UPDATE principals SET avatar=?').run('data:image/png;base64,fixture');
  const current = await f.createMessage({ to: [f.a.id], content: 'Ready?' }, f.owner);
  const result = await next(f, ticket());
  assert.equal(result.state, 'claimed');
  assert.equal(result.message.id, current.id);
  assert.equal(result.message.content, 'Ready?');
  assert.equal(result.agent.id, f.a.id);
  assert.equal(result.thread.title, f.owner.id);
  assert.deepEqual(result.thread.members.map((m) => m.id).sort(), [f.a.id, f.owner.id].sort());
  assert.doesNotMatch(
    JSON.stringify(result),
    /"(avatar|idempotency_key|request_hash|reply_participant_ids)":/,
  );
  assert.ok(result.coordination.instructions);
  assert.equal(count(f.db, 'message_reads'), 1);
  assert.equal(
    f.db.prepare('SELECT message_seq FROM message_reads').get().message_seq,
    current.seq,
  );
  assert.equal(count(f.db, 'browser_message_reads'), 0);
});

test('lost pickup recovers just the reserved input and never moves an old ticket to later work', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ to: [f.a.id] }, f.owner);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(message.created_at) - 25 });
  const body = ticket();
  const first = await next(f, body);
  assert.equal(first.pending_ms, 0, 'clock skew cannot produce negative queue time');
  t.mock.timers.tick(100);
  assert.deepEqual(await next(f, { ...body, holder: crypto.randomUUID(), resume: true }), {
    state: 'recover',
  });
  const resumed = await next(f, { ...body, resume: true });
  assert.equal(resumed.state, 'claimed');
  assert.equal(resumed.pending_ms, 75, 'use the original message time, even on resume');
  assert.equal(resumed.message.id, message.id);
  assert.equal(resumed.fence, first.fence);
  assert.equal(count(f.db, 'delivery_turns'), 1);
  const headers = { 'X-OpenRelay-Receiver': resumed.fence, 'X-OpenRelay-Turn': body.attempt };
  await f.expectCall(201, '/messages', {
    body: { thread_id: message.thread_id, type: 'text', content: 'Done' },
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
  });
  // A crash between the reply and the ACK requires reconciliation, never another model run.
  assert.deepEqual(await next(f, { ...body, resume: true }), { state: 'recover' });
  await f.expectCall(200, '/messages/' + message.id + '/ack', { method: 'POST', headers });
  await f.createMessage({ to: [f.a.id] }, f.owner);
  for (const resume of [false, true]) {
    const replay = await next(f, { ...body, resume });
    assert.notEqual(replay.state, 'claimed');
    assert.equal(replay.message, undefined);
  }
  assert.equal(count(f.db, 'delivery_turns'), 1);
  assert.equal(count(f.db, 'message_reads'), 1);
});

test('an edit fences a recovered pickup and prevents an obsolete ACK', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ to: [f.a.id] }, f.owner);
  const body = ticket();
  const { fence } = await next(f, body);
  await f.expectCall(200, '/messages/' + message.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { content: 'Updated' },
  });
  const replay = await next(f, { ...body, resume: true });
  assert.notEqual(replay.state, 'claimed');
  assert.equal(replay.message, undefined);
  const headers = { 'X-OpenRelay-Receiver': fence, 'X-OpenRelay-Turn': body.attempt };
  await f.expectCall(409, '/messages/' + message.id + '/ack', { method: 'POST', headers });
  assert.equal(f.db.prepare('SELECT acked_at FROM deliveries').get().acked_at, null);
});

test('only the current receiver can claim a different conversation alongside an active turn', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.createMessage({ to: [f.a.id] }, f.owner);
  const later = await f.createMessage({ to: [f.a.id] }, f.owner);
  const other = await f.createMessage({ to: [f.a.id] }, f.b);
  const body = ticket();
  const { fence } = await next(f, body);
  const active = [first.id];
  const competing = await next(f, ticket());
  assert.notEqual(competing.state, 'claimed');
  assert.equal(competing.message, undefined);
  const parallel = { ...ticket(body.holder), active };
  await f.expectCall(409, route, { body: parallel });
  await f.expectCall(409, route, { body: parallel, headers: { 'X-OpenRelay-Receiver': 'stale' } });
  const picked = await next(f, parallel, fence);
  assert.equal(picked.state, 'claimed');
  assert.equal(picked.message.id, other.id);
  assert.equal(picked.fence, fence);
  assert.equal(
    f.db.prepare('SELECT message_seq FROM message_reads WHERE message_seq=?').get(later.seq),
    undefined,
  );
  const headers = { 'X-OpenRelay-Receiver': fence, 'X-OpenRelay-Turn': body.attempt };
  await f.expectCall(200, '/messages/' + first.id + '/ack', { method: 'POST', headers });
  const queued = await next(f, { ...ticket(body.holder), active: [other.id] }, fence);
  assert.equal(queued.message.id, later.id);
});

test('a busy thread is looked up once per pickup, including after its ACK', async (t) => {
  const f = await conversationFixture(t);
  const first = await f.createMessage({ to: [f.a.id] }, f.owner);
  const queued = await f.createMessage({ to: [f.a.id] }, f.owner);
  const other = await f.createMessage({ to: [f.a.id] }, f.b);
  const proof = ticket();
  const { fence } = await next(f, proof);
  const prepare = f.db.prepare.bind(f.db),
    queries = [];
  t.mock.method(f.db, 'prepare', (sql) => {
    if (sql.includes('deliveries_pending_attention')) queries.push(sql);
    return prepare(sql);
  });
  const pick = () => next(f, { ...ticket(proof.holder), active: [first.id] }, fence);
  assert.equal((await pick()).message.id, other.id);
  assert.equal(queries.length, 1);
  // Only the edit revision for the selected message needs a correlated read.
  const plan = prepare('EXPLAIN QUERY PLAN ' + queries[0])
    .all()
    .map((row) => row.detail);
  assert.match(plan.join('\n'), /SEARCH .*deliveries_pending_attention/);
  assert.ok(plan.filter((detail) => detail.includes('CORRELATED')).length <= 1, plan.join('\n'));
  const headers = { 'X-OpenRelay-Receiver': fence, 'X-OpenRelay-Turn': proof.attempt };
  await f.expectCall(200, '/messages/' + first.id + '/ack', { method: 'POST', headers });
  assert.equal((await pick()).message.id, queued.id);
});

test('pickup revalidates the current identity without reloading the avatar on wake', async (t) => {
  const f = await conversationFixture(t);
  const avatar = 'data:image/png;base64,' + 'a'.repeat(59000);
  f.db.prepare('UPDATE principals SET avatar=? WHERE id=?').run(avatar, f.a.id);
  const prepare = f.db.prepare.bind(f.db),
    lengths = [];
  t.mock.method(f.db, 'prepare', (sql) => {
    const stmt = prepare(sql);
    if (sql.includes(' AS token_kind')) {
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        const row = get(...args);
        if (row?.id === f.a.id) lengths.push(row.avatar?.length ?? 0);
        return row;
      };
    }
    return stmt;
  });
  f.env.RECEIVER_WAIT = {
    notify() {},
    async wait() {
      f.db.prepare("UPDATE principals SET name='Renamed' WHERE id=?").run(f.a.id);
      await f.createMessage({ to: [f.a.id] }, f.owner);
      return 'work';
    },
  };
  const result = await next(f, { ...ticket(), wait_ms: 1000 });
  assert.equal(result.agent.name, 'Renamed');
  assert.deepEqual(lengths, [avatar.length, 0, 0]);
});

test('a live lease held by another host rolls back the pickup without losing work', async (t) => {
  const f = await conversationFixture(t);
  const holder = crypto.randomUUID();
  await f.expectCall(200, '/receiver/lease', { body: { holder } });
  const message = await f.createMessage({ to: [f.a.id] }, f.owner);
  assert.deepEqual(await next(f, ticket()), { state: 'busy' });
  assert.equal(count(f.db, 'delivery_turns'), 0);
  assert.equal(count(f.db, 'message_reads'), 0);
  // This ticket was saved locally before the request reached the server.
  const result = await next(f, { ...ticket(holder), resume: true });
  assert.equal(result.message.id, message.id);
});

test('only the exact previous holder and fence for this agent can surrender a lease', async (t) => {
  const f = await conversationFixture(t);
  const holder = crypto.randomUUID();
  const {
    data: { fence },
  } = await f.call('/receiver/lease', { body: { holder } });
  const release = { holder, fence };
  await f.expectCall(400, route, { body: { ...ticket(holder), release } });
  await f.expectCall(400, route, {
    body: { ...ticket(), release },
    headers: { 'X-OpenRelay-Receiver': fence },
  });
  await f.expectCall(200, route, { key: f.b.key, body: { ...ticket(), release } });
  for (const stale of [
    { holder: crypto.randomUUID(), fence },
    { holder, fence: 'stale' },
  ])
    assert.deepEqual(await next(f, { ...ticket(), release: stale }), { state: 'idle' });
  assert.equal(f.db.prepare('SELECT fence FROM receiver_leases').get().fence, fence);
  assert.equal(count(f.db, 'retired_receivers'), 0);
});

test('a retired holder cannot resume an unhandled pickup even with its original attempt', async (t) => {
  const f = await conversationFixture(t);
  await f.createMessage({ to: [f.a.id] }, f.owner);
  const body = ticket();
  const { fence } = await next(f, body);
  await f.expectCall(200, '/receiver/lease', {
    method: 'DELETE',
    body: { holder: body.holder, fence },
  });
  assert.deepEqual(await next(f, { ...body, resume: true }), { state: 'recover' });
  assert.equal(count(f.db, 'receiver_leases'), 0);
  assert.equal(count(f.db, 'delivery_turns'), 1);
  assert.equal(f.db.prepare('SELECT acked_at FROM deliveries').get().acked_at, null);
});

async function exhaustTopic(f) {
  const root = await f.createMessage({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const holder = crypto.randomUUID();
  let input = root;
  for (let n = 0; n < 3; n++) {
    const body = ticket(holder);
    const picked = await next(f, body);
    assert.equal(picked.message.id, input.id);
    const headers = { 'X-OpenRelay-Receiver': picked.fence, 'X-OpenRelay-Turn': body.attempt };
    await f.expectCall(200, '/messages/' + input.id + '/ack', { method: 'POST', headers });
    input = await f.createMessage({ reply_to: root.id, mentions: [f.a.id] }, f.b);
  }
  return { root, holder, input };
}

test('pickup enforces the shared automatic turn budget without retrieving the excess message', async (t) => {
  const f = await conversationFixture(t);
  const { holder, input } = await exhaustTopic(f);
  assert.deepEqual(await next(f, ticket(holder)), { state: 'limited' });
  const delivery = f.db
    .prepare('SELECT settled,acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
    .get(f.a.id, input.seq);
  assert.equal(delivery.settled, 1);
  assert.ok(delivery.acked_at);
  assert.equal(count(f.db, 'delivery_turns'), 3);
  assert.equal(count(f.db, 'message_reads'), 3);
});

test('pickup skips a bounded batch of over-budget replies and resumes only the fresh DM', async (t) => {
  const f = await conversationFixture(t);
  t.mock.method(console, 'warn', () => {});
  const { root, holder } = await exhaustTopic(f);
  for (let n = 1; n < 96; n++)
    await f.createMessage({ reply_to: root.id, mentions: [f.a.id] }, f.b);
  const fresh = await f.createMessage({ to: [f.a.id] }, f.owner);
  const total = f.db.prepare(
    'SELECT COUNT(*) n FROM deliveries WHERE recipient_id=? AND settled=1',
  );
  const settled = () => total.get(f.a.id).n;
  assert.deepEqual(await next(f, ticket()), { state: 'busy' });
  assert.equal(settled(), 0);
  assert.deepEqual(await next(f, ticket(holder)), { state: 'limited' });
  assert.equal(settled(), 64);
  const body = ticket(holder);
  assert.equal((await next(f, body)).message.id, fresh.id);
  assert.equal(settled(), 96);
  assert.equal((await next(f, { ...body, resume: true })).message.id, fresh.id);
  assert.equal(count(f.db, 'delivery_turns'), 4);
  assert.equal(count(f.db, 'message_reads'), 4);
});

// Observe registration and the actual wake reason. A 20s fallback poll must
// never look like a successful immediate pickup, even on a busy test machine.
async function nativePickup(t) {
  const { app, owner, call, url } = await deliveryFixture(t, { autoStart: false });
  const { principal, token } = await call('/agents', owner.access_key, { name: 'Fixture' });
  const send = () =>
    call(
      '/messages',
      owner.access_key,
      { to: [principal.id], type: 'text', content: 'Ready?' },
      { send: true },
    );
  const post = (path, body, headers) => call(path, token.token, body, { method: 'POST', headers });
  async function start(body = ticket(), headers = {}) {
    const entered = Promise.withResolvers();
    const hub = app.agentEvents;
    const wait = hub.wait.bind(hub);
    t.mock.method(hub, 'wait', (...args) => {
      const pending = wait(...args);
      entered.resolve({ pending });
      return pending;
    });
    const response = fetch(
      url + '/api/v1' + route,
      jsonInit({ key: token.token, headers, body: { ...body, wait_ms: 20000 } }),
    );
    const { pending } = await Promise.race([entered.promise, response]);
    assert.ok(pending, 'pickup finished before entering the wait');
    assert.equal(hub.connectionCount(principal.id), 1);
    return async (status = 200) => {
      const result = await response;
      assert.equal(await pending, 'work');
      assert.equal(hub.connectionCount(principal.id), 0);
      assert.equal(result.status, status);
      return result.json();
    };
  }
  return { db: app.database, principal, send, post, start };
}

test('a send wakes a waiting pickup and reserves the durable message in one HTTP response', async (t) => {
  const { db, start, send } = await nativePickup(t);
  const finish = await start();
  assert.equal(count(db, 'receiver_leases'), 0);
  const { message } = await send();
  const data = await finish();
  assert.equal(data.state, 'claimed');
  assert.equal(data.message.id, message.id);
  assert.equal(count(db, 'delivery_turns'), 1);
});

test('the next wait releases its prior lease and safely resumes a lost response', async (t) => {
  const { db, start, send, post } = await nativePickup(t);
  const { message: first } = await send();
  const prior = ticket();
  const { fence } = await post(route, prior);
  await post('/messages/' + first.id + '/ack', undefined, {
    'X-OpenRelay-Receiver': fence,
    'X-OpenRelay-Turn': prior.attempt,
  });
  const body = { ...ticket(), release: { holder: prior.holder, fence } };
  const finish = await start(body);
  assert.equal(count(db, 'receiver_leases'), 0);
  assert.equal(db.prepare('SELECT holder FROM retired_receivers').get().holder, prior.holder);
  const { message: second } = await send();
  const lost = await finish();
  assert.equal(lost.message.id, second.id);
  assert.notEqual(lost.fence, fence);
  assert.deepEqual(await post(route, body), { state: 'recover' });
  const resumed = await post(route, { ...body, resume: true });
  assert.equal(resumed.message.id, second.id);
  assert.equal(resumed.fence, lost.fence);
  assert.equal(db.prepare('SELECT fence FROM receiver_leases').get().fence, lost.fence);
  assert.equal(count(db, 'delivery_turns'), 2);
  assert.equal(count(db, 'message_reads'), 2);
});

test('pickup rejects a key revoked while the request waited', async (t) => {
  const { db, principal, start, send } = await nativePickup(t);
  const finish = await start();
  db.prepare('UPDATE tokens SET revoked_at=? WHERE principal_id=?').run(
    new Date().toISOString(),
    principal.id,
  );
  await send();
  assert.equal((await finish(401)).message, undefined);
  for (const name of ['receiver_leases', 'message_reads', 'delivery_turns'])
    assert.equal(count(db, name), 0);
});

test('a fence that expires while waiting cannot reserve newly arrived work', async (t) => {
  const { db, start, send, post } = await nativePickup(t);
  const body = ticket();
  const { fence } = await post('/receiver/lease', { holder: body.holder });
  const finish = await start(body, { 'X-OpenRelay-Receiver': fence });
  db.prepare('UPDATE receiver_leases SET expires_at=0').run();
  await send();
  assert.equal((await finish(409)).error.code, 'receiver_lease_lost');
  assert.equal(count(db, 'message_reads'), 0);
  assert.equal(count(db, 'delivery_turns'), 0);
});

for (const batch of [false, true]) {
  test(
    (batch ? 'batch' : 'single') +
      ' ACK wakes a pickup waiting for the next message in the same conversation',
    async (t) => {
      const { db, start, send, post } = await nativePickup(t);
      const { message: first } = await send();
      const { message: second } = await send();
      const body = ticket();
      const { fence, message } = await post(route, body);
      assert.equal(message.id, first.id);
      const finish = await start(
        { ...ticket(body.holder), active: [first.id], serial: batch },
        { 'X-OpenRelay-Receiver': fence },
      );
      // Another message in the blocked chat must leave this HTTP request
      // parked until the ACK. The earlier queued input still comes first.
      await send();
      assert.equal(count(db, 'message_reads'), 1);
      const headers = { 'X-OpenRelay-Receiver': fence, 'X-OpenRelay-Turn': body.attempt };
      if (batch) await post('/inbox/ack', { message_ids: [first.id] }, headers);
      else await post('/messages/' + first.id + '/ack', undefined, headers);
      const picked = await finish();
      assert.equal(picked.message.id, second.id);
      assert.equal(picked.fence, fence);
      assert.equal(count(db, 'message_reads'), 2);
    },
  );
}

for (const settled of [false, true]) {
  test(
    'ineligible hints keep the original deadline until ' + (settled ? 'drain' : 'expiry'),
    async (t) => {
      const f = await conversationFixture(t);
      const first = await f.createMessage({ to: [f.a.id] }, f.owner);
      const body = ticket();
      const { fence } = await next(f, body);
      const waits = [];
      let elapsed = 0;
      t.mock.method(performance, 'now', () => elapsed);
      f.env.RECEIVER_WAIT = {
        notify() {},
        async wait(_id, _signal, remaining) {
          waits.push(remaining);
          assert.ok(waits.length <= 3, 'a hint must not extend the wait');
          elapsed += 400;
          if (settled && waits.length === 2) {
            const headers = { 'X-OpenRelay-Receiver': fence, 'X-OpenRelay-Turn': body.attempt };
            await f.expectCall(200, '/messages/' + first.id + '/ack', { method: 'POST', headers });
          }
          return 'work';
        },
      };
      const pickup = { ...ticket(body.holder), active: [first.id], wait_ms: 1000 };
      assert.deepEqual(await next(f, pickup, fence), { state: settled ? 'drained' : 'idle' });
      assert.deepEqual(waits, settled ? [1000, 600] : [1000, 600, 200]);
      assert.equal(count(f.db, 'message_reads'), 1);
    },
  );
}

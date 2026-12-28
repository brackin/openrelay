import assert from 'node:assert/strict';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';

const holder = 'fixture-receiver-1';
const target = {
  provider: 'webhook',
  url: 'https://receiver.example.com/wake',
  token: 'fixture-wake-secret',
};

export async function subscription(device = 'one') {
  const { publicKey } = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/fixture-' + device,
    keys: {
      p256dh: Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url'),
      auth: Buffer.alloc(16, 1).toString('base64url'),
    },
  };
}

function committedOnce(results, status = 200) {
  const [accepted, replay] = results.sort((a, b) => a.status - b.status);
  assert.equal(accepted.status, status);
  assert.equal(replay.status, 409);
  assert.equal(replay.data.error.code, 'operation_applied');
  return accepted.data;
}

async function wakeFixture(t) {
  const f = await conversationFixture(t);
  const options = {
    clock: () => Date.now(),
    fetcher: async (_url, init) => {
      const { challenge } = JSON.parse(init.body);
      return challenge ? Response.json({ challenge }) : new Response(null, { status: 200 });
    },
  };
  const native = new NativeWakeDispatcher(f.db, options);
  const events = new McpEventsService(f.db, options);
  Object.assign(f.env, { NATIVE_WAKE: native, MCP_EVENTS: events });
  const message = await f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
  const wake = (method, path, body) =>
    f.call('/agents/' + f.a.id + '/' + path, {
      key: f.owner.key,
      method,
      body,
      headers: { 'Idempotency-Key': 'wake-replay' },
    });
  return { ...f, native, events, wake, message };
}

async function callback(f) {
  const { id } = await f.events.subscribe(
    { principalId: f.a.id, tokenId: 'tok_' + f.a.id, origin },
    {
      name: 'inbox.ready',
      delivery: {
        mode: 'webhook',
        url: target.url,
        secret: 'whsec_' + Buffer.alloc(32, 3).toString('base64'),
      },
    },
  );
  return { subscription_id: id };
}

export const cases = {
  'POST /receiver/next': async (t, twice) => {
    const f = await conversationFixture(t);
    const first = await f.createMessage({ to: [f.a.id] }, f.owner);
    await f.createMessage({ to: [f.a.id] }, f.owner);
    const body = { holder: crypto.randomUUID(), attempt: crypto.randomUUID() };
    const pair = await twice(() => f.call('/receiver/next', { body }));
    assert.deepEqual(
      pair.map((r) => r.status),
      [200, 200],
    );
    assert.deepEqual(pair.map((r) => r.data.state).sort(), ['claimed', 'recover']);
    const winner = pair.find((r) => r.data.state === 'claimed').data;
    assert.equal(winner.message.id, first.id);
    assert.equal(f.db.prepare('SELECT fence FROM receiver_leases').get().fence, winner.fence);
    for (const table of ['delivery_turns', 'message_reads'])
      assert.deepEqual(
        f.db
          .prepare('SELECT message_seq FROM ' + table)
          .all()
          .map((row) => row.message_seq),
        [first.seq],
      );
    assert.equal(
      f.db.prepare('SELECT count(*) n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
    );
  },
  'POST /receiver/claim': async (t, twice) => {
    const f = await conversationFixture(t);
    const msg = await f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
    const body = { attempt: crypto.randomUUID(), messages: [{ message_id: msg.id, revision: 0 }] };
    const results = await twice(() => f.call('/receiver/claim', { body }));
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200],
    );
    assert.deepEqual(results.map((r) => r.data.items[0].state).sort(), ['busy', 'claimed']);
    assert.equal(f.db.prepare('SELECT count(*) n FROM delivery_turns').get().n, 1);
    assert.equal(f.db.prepare('SELECT acked_at FROM deliveries').get().acked_at, null);
  },
  'POST /receiver/lease': async (t, twice) => {
    const f = await conversationFixture(t);
    const [a, b] = await twice(() => f.call('/receiver/lease', { body: { holder } }));
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(a.data.acquired, true);
    assert.deepEqual(b.data, a.data);
    assert.equal(f.db.prepare('SELECT fence FROM receiver_leases').get().fence, a.data.fence);
    const message = await f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
    const working = () => f.db.prepare('SELECT revision FROM working_revision').get().revision;
    const before = working();
    const renew = () =>
      f.call('/receiver/lease', {
        body: { holder, working_message_id: message.id },
        headers: { 'X-OpenRelay-Receiver': a.data.fence },
      });
    const [left, right] = await twice(renew);
    assert.deepEqual(left.data, a.data);
    assert.deepEqual(right.data, a.data);
    assert.equal(working() - before, 1, 'one working signal per renewal');
    t.mock.timers.tick(1000);
    const later = await renew();
    assert.equal(later.data.expires_at, a.data.expires_at + 1000);
    assert.equal(working() - before, 2, 'a later renewal extends presence');
  },
  'DELETE /receiver/lease': async (t, twice) => {
    const f = await conversationFixture(t);
    const {
      data: { fence },
    } = await f.call('/receiver/lease', { body: { holder } });
    const results = await twice(() =>
      f.call('/receiver/lease', { method: 'DELETE', body: { holder, fence } }),
    );
    for (const r of results) assert.deepEqual(r.data, { released: true });
    assert.equal(f.db.prepare('SELECT count(*) n FROM receiver_leases').get().n, 0);
  },
  'PUT /agents/{id}/native-wake': async (t, twice) => {
    const f = await wakeFixture(t);
    const saved = committedOnce(await twice(() => f.wake('PUT', 'native-wake', target)));
    assert.equal(saved.configured, true);
    assert.equal(
      f.db.prepare('SELECT revision FROM native_wake_targets').get().revision,
      saved.revision,
    );
    assert.equal(
      f.db.prepare('SELECT target_seq FROM native_wake_queue').get().target_seq,
      f.message.seq,
    );
  },
  'DELETE /agents/{id}/native-wake': async (t, twice) => {
    const f = await wakeFixture(t);
    await f.native.configure(f.a.id, target);
    const saved = committedOnce(await twice(() => f.wake('DELETE', 'native-wake')));
    assert.equal(saved.configured, false);
    assert.equal(f.db.prepare('SELECT count(*) n FROM native_wake_targets').get().n, 0);
    assert.equal(
      f.db.prepare('SELECT state FROM native_wake_queue').get().state,
      'waiting_for_connection',
    );
  },
  'POST /agents/{id}/native-wake/retry': async (t, twice) => {
    const f = await wakeFixture(t);
    await f.native.configure(f.a.id, target);
    await f.native.dispatch(f.a.id);
    assert.equal((await f.native.status(f.a.id)).state, 'accepted');
    const saved = committedOnce(await twice(() => f.wake('POST', 'native-wake/retry', {})));
    assert.equal(saved.state, 'queued');
    assert.equal(saved.pending_wake_count, 1);
    assert.match(
      f.db.prepare('SELECT event_id FROM native_wake_queue').get().event_id,
      /^wake_manual_/,
    );
  },
  'DELETE /agents/{id}/event-wake': async (t, twice) => {
    const f = await wakeFixture(t);
    const body = await callback(f);
    const saved = committedOnce(await twice(() => f.wake('DELETE', 'event-wake', body)));
    assert.equal(saved.active_subscriptions, 0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM mcp_event_queue').get().n, 0);
  },
  'POST /agents/{id}/event-wake/retry': async (t, twice) => {
    const f = await wakeFixture(t);
    const body = await callback(f);
    const ready = f.db.prepare('SELECT next_attempt_at FROM mcp_event_queue').get().next_attempt_at;
    f.events.clock = () => ready;
    await f.events.dispatch(body.subscription_id);
    assert.equal((await f.events.status(f.a.id)).subscriptions[0].state, 'accepted');
    const saved = committedOnce(await twice(() => f.wake('POST', 'event-wake/retry', body)));
    assert.equal(saved.active_subscriptions, 1);
    assert.equal(saved.pending_count, 1);
    assert.equal(saved.subscriptions[0].state, 'queued');
    assert.equal(
      f.db.prepare('SELECT target_seq FROM mcp_event_queue').get().target_seq,
      f.message.seq,
    );
  },
  'POST /push/subscriptions': async (t, twice) => {
    const f = await conversationFixture(t);
    const headers = {
      Cookie: await f.session(),
      Origin: origin,
      'Idempotency-Key': 'push-registration',
    };
    const body = await subscription();
    const saved = committedOnce(
      await twice(() => f.call('/push/subscriptions', { headers, key: null, body })),
      201,
    );
    assert.equal(
      f.db.prepare('SELECT generation FROM push_subscriptions').get().generation,
      saved.generation,
    );
  },
  'DELETE /push/subscriptions': async (t, twice) => {
    const f = await conversationFixture(t);
    const headers = { Cookie: await f.session(), Origin: origin };
    const sub = await subscription();
    await f.expectCall(201, '/push/subscriptions', { key: null, headers, body: sub });
    const body = { endpoint: sub.endpoint };
    headers['Idempotency-Key'] = 'push-removal';
    const result = committedOnce(
      await twice(() =>
        f.call('/push/subscriptions', { key: null, headers, method: 'DELETE', body }),
      ),
    );
    assert.equal(result.ok, true);
    assert.equal(f.db.prepare('SELECT count(*) n FROM push_subscriptions').get().n, 0);
  },
  'POST /browser/notifications/read': async (t, twice) => {
    const f = await conversationFixture(t);
    const headers = { Cookie: await f.session(), Origin: origin };
    const first = await f.createMessage({ to: [f.owner.id] });
    await f.createMessage({ to: [f.owner.id] });
    const body = { through_seq: String(first.seq) };
    const results = await twice(() =>
      f.call('/browser/notifications/read', { key: null, headers, body }),
    );
    assert.deepEqual(results.map((r) => r.data.marked_read).sort(), [0, 1]);
    assert.deepEqual(
      f.db
        .prepare('SELECT message_seq FROM browser_message_reads')
        .all()
        .map((row) => row.message_seq),
      [first.seq],
    );
    assert.equal(
      f.db.prepare('SELECT count(*) n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
    );
  },
};

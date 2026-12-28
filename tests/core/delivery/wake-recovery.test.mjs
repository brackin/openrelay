import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { origin } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

const target = {
  provider: 'webhook',
  url: 'https://example.com/new-hook',
  token: 'fixture-only-signed-hook',
};

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const { f, wake, events, calls } = await wakeFixture(t);
  freezeSqlite(f.db);
  t.after(() => Promise.all([wake.close(), events.close()]));
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return { f, wake, events, calls, tick };
}

test('starting both outboxes picks up already due work on the next turn', async (t) => {
  const { f, wake, events, calls, tick } = await fixture(t);
  await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  assert.deepEqual(calls, { native: [], events: [] });
  wake.start();
  events.start();
  await tick(1);
  const sent = Date.now();
  assert.deepEqual(calls, { native: [sent], events: [sent] });
  await tick(4000);
  assert.deepEqual(calls, { native: [sent], events: [sent] });
});

test('connecting a pending inbox advances the timer without waiting for its safety poll', async (t) => {
  const { f, wake, calls, tick } = await fixture(t);
  await wake.configure(f.b.id, null);
  wake.start();
  await f.createMessage({ to: [f.b.id] }, f.owner);
  await tick(1);
  assert.equal(calls.native.length, 0);
  await wake.configure(f.b.id, target);
  await tick(1);
  assert.deepEqual(calls.native, [Date.now()]);
});

test('a native retry uses the next turn or the remaining cooldown, once per batch', async (t) => {
  const { f, wake, calls, tick } = await fixture(t);
  wake.start();
  await f.createMessage({ to: [f.b.id] }, f.owner);
  await tick(1);
  const first = Date.now();
  await tick(2000);
  await wake.retry(f.b.id);
  await wake.retry(f.b.id);
  assert.deepEqual(calls.native, [first]);
  await tick(1);
  const retried = Date.now();
  assert.deepEqual(calls.native, [first, retried]);
  await tick(1500);
  await wake.retry(f.b.id);
  await tick(499);
  assert.deepEqual(calls.native, [first, retried]);
  await tick(1);
  assert.deepEqual(calls.native, [first, retried, retried + 2000]);
});

for (const late of [false, true]) {
  test('MCP shares slots across agents ' + (late ? 'on refill' : 'on startup'), async (t) => {
    const { f, events, tick } = await fixture(t);
    const peer = 'https://example.com/peer';
    const held = new Map();
    const starts = [];
    events.fetcher = async (url, { body, signal }) => {
      const { type, challenge } = JSON.parse(body);
      if (type === 'verification') return Response.json({ challenge });
      starts.push(url);
      const { promise, resolve } = Promise.withResolvers();
      held.set(url, resolve);
      signal.addEventListener('abort', resolve, { once: true });
      await promise;
      held.delete(url);
      return new Response(null, { status: 202 });
    };
    const subscribe = ({ id }, url) =>
      events.subscribe(
        { principalId: id, tokenId: 'tok_' + id, origin },
        {
          name: 'inbox.ready',
          arguments: {},
          delivery: {
            mode: 'webhook',
            url,
            secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64'),
          },
        },
      );
    // The fixture already gives the first agent one subscription.
    for (let i = 1; i < 8; i++) await subscribe(f.a, 'https://example.com/held/' + i);
    await subscribe(f.b, peer);
    if (late) events.start();
    await f.createMessage({ to: [f.a.id] }, f.owner);
    await tick(1);
    await f.createMessage({ to: [f.b.id] }, f.owner);
    if (!late) events.start();
    await tick(1);
    assert.equal(held.size, 4);
    if (late) {
      assert.equal(starts.length, 4);
      held.get(starts[0])();
      await settle();
      await settle();
      assert.equal(starts[4], peer, 'the first free slot belongs to the waiting agent');
    }
    assert.equal(held.size, 4);
    assert.ok(held.has(peer), 'the peer gets a slot while the other callbacks are still open');
    for (let wave = 0; wave < 3; wave++) {
      for (const resolve of held.values()) resolve();
      await settle();
      await settle();
    }
    assert.equal(held.size, 0);
    assert.equal(starts.length, 9);
    assert.equal(new Set(starts).size, 9);
  });
}

test('a replaced callback releases its slot, retaining the original cooldown and quota', async (t) => {
  const { f, wake, tick } = await fixture(t);
  const original = { ...target, url: 'https://example.com/old-hook' };
  const sent = [];
  const closing = Promise.withResolvers();
  wake.fetcher = async (url, { signal }) => {
    sent.push({ url, signal, at: Date.now() });
    if (url === original.url) await closing.promise;
    // A late success from the old URL must never settle its replacement.
    return new Response(null, { status: 200 });
  };
  await wake.configure(f.b.id, original);
  wake.start();
  const message = await f.createMessage({ to: [f.b.id] }, f.owner);
  try {
    await tick(1);
    assert.equal(sent[0].url, original.url);
    await tick(99);
    await wake.configure(f.b.id, original);
    await assert.rejects(
      wake.configure(f.b.id, target, () => {
        throw Error('stale');
      }),
      /stale/,
    );
    assert.equal(sent[0].signal.aborted, false, 'no change committed');
    await wake.configure(f.b.id, target);
    assert.equal(sent[0].signal.aborted, true);
    // Let the poll see the replacement while the old request still owns the slot.
    await tick(1900);
  } finally {
    closing.resolve();
  }
  await Promise.all(wake.inFlight.values());
  await settle();
  assert.equal(sent.length, 1);
  await tick(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].url, target.url);
  assert.equal(sent[1].at - sent[0].at, 2000);
  const row = f.db.prepare('SELECT * FROM native_wake_queue WHERE principal_id=?').get(f.b.id);
  assert.equal(row.accepted_seq, message.seq);
  assert.equal(row.window_attempts, 2);
  await tick(10000);
  assert.equal(sent.length, 2);
});

test('disabling an agent releases its native callback slot while other leases stay live', async (t) => {
  const { f, wake, calls, tick } = await fixture(t);
  const old = [f.a, f.c, await f.identity('first'), await f.identity('second')];
  const held = new Map();
  const original = wake.fetcher;
  wake.fetcher = async (url, init) => {
    if (!url.startsWith(target.url)) return original(url, init);
    const { signal } = init;
    held.set(url, signal);
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return new Response(null, { status: 200 });
  };
  try {
    wake.start();
    for (const agent of old) {
      await wake.configure(agent.id, { ...target, url: target.url + '/' + agent.id });
      await f.createMessage({ to: [agent.id] }, f.owner);
    }
    await tick(1);
    assert.equal(held.size, 4);
    // The disable trigger removes the target and lease without calling configure().
    f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.a.id);
    await f.createMessage({ to: [f.b.id] }, f.owner);
    await tick(1);
    await settle(); // Refill runs after the aborted request frees its slot.
    assert.equal(held.get(target.url + '/' + f.a.id).aborted, true);
    assert.equal([...held.values()].filter((signal) => signal.aborted).length, 1);
    assert.deepEqual(calls.native, [Date.now()]);
    const row = f.db.prepare('SELECT * FROM native_wake_queue WHERE principal_id=?').get(f.a.id);
    assert.equal(row.state, 'disabled');
    assert.equal(row.window_attempts, 1);
  } finally {
    await wake.close();
  }
});

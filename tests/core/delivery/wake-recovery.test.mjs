import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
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

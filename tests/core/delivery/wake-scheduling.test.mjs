import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { StatementSync } from 'node:sqlite';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

test('idle wake polls keep checking deadlines without rescanning unchanged queues', async (t) => {
  const { f, wake, events } = await wakeFixture(t);
  let now = Date.now();
  wake.clock = events.clock = () => now;
  const until = now + 30000;
  f.db
    .prepare('UPDATE mcp_event_subscriptions SET previous_secret=secret,previous_secret_until=?')
    .run(until);
  const expiry = () =>
    f.db.prepare('SELECT previous_secret_until FROM mcp_event_subscriptions').get()
      .previous_secret_until;
  const writes = t.mock.method(StatementSync.prototype, 'run');
  const reads = t.mock.method(StatementSync.prototype, 'all');
  const run = () => Promise.all([wake.runOnce(), events.runOnce()]);
  try {
    await run();
    writes.mock.resetCalls();
    reads.mock.resetCalls();
    now = until - 1;
    await run();
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(
      reads.mock.calls.filter((call) => call.this.sourceSQL.includes('next_attempt_at<=')).length,
      2,
    );
    assert.equal(expiry(), until);
    now = until;
    await run();
    assert.equal(expiry(), null, 'the previous secret expires on time without any other writes');
    await run();

    // Queue bookkeeping is excluded from read summaries but must invalidate maintenance.
    wake.write('UPDATE native_wake_queue SET cooldown_until=?', now + 86400000);
    const cooldown = () =>
      f.db.prepare('SELECT cooldown_until FROM native_wake_queue').get().cooldown_until;
    await run();
    assert.equal(cooldown(), now);
    await run();
    now -= 86400000;
    await run();
    assert.equal(cooldown(), now, 'a backward clock change forces a new scan');
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

test('idle wakes fire next turn, then a burst shares one trailing wake at cooldown', async (t) => {
  // SQLite uses wall time for new intents. Advance the dispatcher clock beyond it.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() + 10000 });
  const { f, calls, wake, events } = await wakeFixture(t);
  const post = async () => {
    const result = await f.send({ thread_id: 'thr_team' }, { key: f.owner.key });
    assert.equal(result.status, 201);
    return result.data.message.seq;
  };
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  try {
    wake.start();
    events.start();
    await post();
    for (const queue of ['native_wake_queue', 'mcp_event_queue']) {
      const row = f.db
        .prepare(
          "SELECT next_attempt_at <= unixepoch('subsec')*1000 AS due FROM " +
            queue +
            " WHERE state='queued'",
        )
        .get();
      assert.equal(row.due, 1);
    }
    await tick(1);
    const first = Date.now();
    // An already handled batch never extends the normal provider cooldown.
    f.db.prepare("UPDATE deliveries SET acked_at='handled'").run();
    assert.deepEqual(calls, { native: [first], events: [first] });
    await post();
    await tick(500);
    const latest = await post();
    await tick(1499);
    assert.deepEqual(calls, { native: [first], events: [first] });
    await tick(1);
    await tick(4000);
    for (const times of Object.values(calls)) assert.deepEqual(times, [first, first + 2000]);
    for (const queue of ['native_wake_queue', 'mcp_event_queue'])
      assert.equal(
        f.db.prepare('SELECT accepted_seq FROM ' + queue + " WHERE state='accepted'").get()
          .accepted_seq,
        latest,
      );
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

test('an unacknowledged accepted wake cannot revive a handled retry ahead of newer mail', async (t) => {
  const { f, wake, events } = await wakeFixture(t);
  const post = async () =>
    (await f.send({ thread_id: 'thr_team' }, { key: f.owner.key })).data.message.seq;
  const native = [],
    signed = [];
  let stamp = Date.now() + 10000;
  wake.clock = events.clock = () => stamp;
  wake.fetcher = async (_url, { body }) => {
    native.push(JSON.parse(body).latest_seq);
    return new Response(null, { status: native.length === 2 ? 503 : 200 });
  };
  events.fetcher = async (_url, { body }) => {
    signed.push(JSON.parse(body).data.latest_sequence);
    return new Response(null, { status: signed.length === 2 ? 503 : 200 });
  };
  const run = async () => {
    stamp += 60000;
    await Promise.all([wake.runOnce(), events.runOnce()]);
  };
  try {
    const accepted = await post();
    await run();
    const handled = await post();
    await run();
    const latest = await post();
    f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(handled);
    await run();
    await run();
    for (const seen of [native, signed]) assert.deepEqual(seen, [accepted, handled, latest]);
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

test('new Team mail wakes both transports at the stored deadline, once per batch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const { f, calls, wake, events } = await wakeFixture(t);
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await settle();
  }
  async function post() {
    const result = await f.send({ thread_id: 'thr_team' }, { key: f.owner.key });
    assert.equal(result.status, 201);
    return result.data.message.seq;
  }
  try {
    wake.start();
    events.start();
    await tick(250);
    const deadline = Date.now() + 1000;
    await post();
    // SQLite's wall clock is independent of the test clock.
    for (const queue of ['native_wake_queue', 'mcp_event_queue']) {
      const update = f.db.prepare(
        'UPDATE ' + queue + " SET next_attempt_at=? WHERE state='queued'",
      );
      assert.equal(update.run(deadline).changes, 1);
    }
    await tick(300);
    const latest = await post();
    await tick(450); // Existing one-second safety poll, before the mail is due.
    await tick(249);
    assert.deepEqual(calls, { native: [], events: [] });
    await tick(1);
    assert.deepEqual(calls, { native: [deadline], events: [deadline] });
    for (const queue of ['native_wake_queue', 'mcp_event_queue']) {
      const record = f.db
        .prepare('SELECT accepted_seq FROM ' + queue + " WHERE state='accepted'")
        .get();
      assert.equal(record.accepted_seq, latest);
    }
    await tick(4000);
    assert.deepEqual(calls, { native: [deadline], events: [deadline] });
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

for (const held of [false, true]) {
  test(
    'the next native wake honors the new deadline after ' +
      (held ? 'in-flight acceptance' : 'an outstanding delivery deferral'),
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
      const { f, calls, wake, events } = await wakeFixture(t);
      freezeSqlite(f.db);
      const release = Promise.withResolvers();
      const fetcher = wake.fetcher;
      wake.fetcher = async (...args) => {
        const response = await fetcher(...args);
        if (held && calls.native.length === 1) await release.promise;
        return response;
      };
      const tick = async (ms) => {
        t.mock.timers.tick(ms);
        await settle();
      };
      const post = () => f.createMessage({ to: [f.b.id] }, f.owner);
      try {
        wake.start();
        const first = await post();
        await tick(1);
        const sent = Date.now();
        await post();
        await tick(1); // The new-mail hint runs while the row is leased or cooling down.
        await tick(1998); // Safety poll.
        await tick(1); // Cooldown elapsed. Unhandled mail defers the second callback.
        release.resolve();
        await settle();
        // An in-flight acceptance can reconsider newer work immediately.
        // Leave out the settlement hint here to exercise the fallback timer.
        if (held) await tick(1);
        const due = Date.now() + 1000;
        const row = f.db
          .prepare(
            'SELECT next_attempt_at, window_attempts FROM native_wake_queue WHERE principal_id=?',
          )
          .get(f.b.id);
        assert.equal(row.next_attempt_at, due);
        assert.equal(row.window_attempts, 1);
        await f.expectCall(200, '/messages/' + first.id + '/ack', { key: f.b.key, body: {} });
        await tick(999);
        assert.deepEqual(calls.native, [sent]);
        await tick(1);
        assert.deepEqual(calls.native, [sent, due]);
        await tick(4000);
        assert.deepEqual(calls.native, [sent, due]);
      } finally {
        release.resolve();
        await Promise.all([wake.close(), events.close()]);
      }
    },
  );
}

test('manual and stopped outboxes stay quiet, including a scheduled wake cancelled at shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const { f, calls, wake, events } = await wakeFixture(t);
  wake.start();
  const result = await f.send({ thread_id: 'thr_team' }, { key: f.owner.key });
  assert.equal(result.status, 201);
  await wake.close();
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(calls, { native: [], events: [] });
  await events.runOnce();
  assert.deepEqual(calls, { native: [], events: [Date.now()] });
  await events.close();
});

test('a timer hint during a full batch preserves the next safety poll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const queue = new Map(['a', 'b', 'c', 'd'].map((id) => [id, 0]));
  const wake = new NativeWakeDispatcher({
    prepare() {
      return {
        get: () => undefined,
        run: () => ({ changes: 0 }),
        all(horizon) {
          return [...queue]
            .filter(([, due]) => due <= horizon)
            .slice(0, 4)
            .map(([principal_id, next_attempt_at]) => ({ principal_id, next_attempt_at }));
        },
      };
    },
  });
  const held = Promise.withResolvers();
  const starts = [];
  wake.dispatch = async (id) => {
    starts.push([id, Date.now()]);
    queue.delete(id);
    if (id !== 'e') await held.promise;
  };
  try {
    wake.start();
    const wave = wake.runOnce();
    await settle();
    assert.equal(starts.length, 4);
    queue.set('e', 1000);
    wake.onMessage();
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(starts.length, 4, 'the earlier check respects the callback limit');
    t.mock.timers.tick(100);
    held.resolve();
    await wave;
    t.mock.timers.tick(900);
    await settle();
    assert.equal(starts.length, 5, 'the original two-second poll must still run');
    assert.equal(starts[4][0], 'e');
    assert.ok(starts[4][1] >= 1100);
  } finally {
    held.resolve();
    await wake.close();
  }
});

test('a broken wake hint cannot fail a committed send or suppress the other transport', async (t) => {
  const { f, wake, events } = await wakeFixture(t);
  const log = t.mock.method(console, 'warn', () => {});
  const native = t.mock.method(wake, 'onMessage', () => {
    throw new Error('private timer details');
  });
  const mcp = t.mock.method(events, 'onMessage');
  const options = { key: f.owner.key, idempotencyKey: 'wake-hint-replay' };
  try {
    const send = await f.send({ thread_id: 'thr_team' }, options);
    assert.equal(send.status, 201);
    const replay = await f.send({ thread_id: 'thr_team' }, options);
    assert.equal(replay.status, 200);
    assert.equal(replay.data.message.id, send.data.message.id);
    assert.equal(native.mock.callCount(), 1);
    assert.equal(mcp.mock.callCount(), 1);
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      [[JSON.stringify({ code: 'wake_timer_deferred' })]],
    );
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

test('successive wakes wait for outstanding handling, coalesce and recover without duplicate inbox pickups', async (t) => {
  const { f, calls, wake, events } = await wakeFixture(t);
  let now = Date.now() + 10000;
  wake.clock = events.clock = () => now;
  const run = async (delta) => {
    now += delta;
    await Promise.all([wake.runOnce(), events.runOnce()]);
  };
  const post = async () =>
    (await f.send({ thread_id: 'thr_team' }, { key: f.owner.key })).data.message;
  const ack = async (m) => {
    for (const { key } of [f.a, f.b])
      assert.equal((await f.call('/messages/' + m.id + '/ack', { key, body: {} })).status, 200);
  };
  const counts = () => [calls.native.length, calls.events.length];
  try {
    const a = await post();
    await run(0);
    assert.deepEqual(counts(), [1, 1]);
    const b = await post();
    await run(3158);
    assert.equal(wake.timer, null, 'deferral must not start a manual outbox');
    assert.equal(events.timer, null);
    assert.deepEqual(counts(), [1, 1]);
    const c = await post();
    await run(3000);
    assert.deepEqual(counts(), [1, 1]);
    await ack(a);
    await run(1000);
    assert.deepEqual(counts(), [2, 2]);
    const d = await post();
    await run(3000);
    await ack(b);
    await run(1000);
    assert.deepEqual(counts(), [2, 2], 'partial ACK must not start a second worker');
    await ack(c);
    await ack(d);
    await run(1000);
    assert.deepEqual(counts(), [2, 2], 'skip fully handled trailing work');
    await post();
    await run(1);
    assert.deepEqual(counts(), [3, 3], 'an idle inbox still wakes immediately');
    await post();
    await run(3000);
    assert.deepEqual(counts(), [3, 3]);
    await run(45000);
    assert.deepEqual(counts(), [4, 4], 'a stalled run cannot starve newer mail');
    await run(60000);
    assert.deepEqual(counts(), [4, 4], 'no repeat without new work');
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

test('after a forward wall-clock change a new wake overtakes the old safety timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { f, calls, wake, events } = await wakeFixture(t);
  let adjustment = 0;
  const wall = () => Date.now() + adjustment;
  wake.clock = events.clock = wall;
  freezeSqlite(f.db, wall);
  const tick = async () => {
    t.mock.timers.tick(1);
    await settle();
  };
  try {
    wake.start();
    events.start();
    await tick(); // Startup completed, both relative safety timers are still armed.
    adjustment = 3000;
    await f.createMessage({ thread_id: 'thr_team' }, f.owner);
    await tick();
    assert.deepEqual(calls, { native: [Date.now()], events: [Date.now()] });
    await f.createMessage({ thread_id: 'thr_team' }, f.owner);
    await tick();
    assert.deepEqual(
      calls,
      { native: [Date.now() - 1], events: [Date.now() - 1] },
      'cooldowns are unchanged',
    );
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
});

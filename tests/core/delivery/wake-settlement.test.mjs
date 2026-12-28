import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { wakeSettlementSql } from '../../../server/wake-settlement.mjs';
import { migrate } from '../../../server/sqlite.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

async function exercise(t, run) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  const { f, calls, wake, events } = await wakeFixture(t);
  freezeSqlite(f.db);
  f.env.RECEIVER_WAIT = {
    notify(principal) {
      assert.equal(f.db.isTransaction, false);
      wake.onSettlement(principal);
      events.onSettlement(principal);
    },
  };
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  const post = () => f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const ack = async (message) => {
    for (const { key } of [f.a, f.b])
      await f.expectCall(200, '/messages/' + message.id + '/ack', { key, body: {} });
  };
  const close = (message) =>
    f.expectCall(200, '/topics/' + message.id + '/closed', {
      key: f.owner.key,
      method: 'PUT',
      body: { closed: true },
    });
  const check = (...times) => assert.deepEqual(calls, { native: times, events: times });
  try {
    await run({ f, wake, events, post, ack, close, tick, check });
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
}

test('one MCP settlement looks up only its own subscriptions and startup visits active states', (t) =>
  exercise(t, async ({ f, events }) => {
    const plan = (sql, params) =>
      f.db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all({ now: Date.now(), updated: Date.now(), ...params })
        .map((row) => row.detail)
        .join('\n');
    const single = plan(events.releaseHandled.sourceSQL, { principal: f.a.id });
    assert.match(single, /SEARCH mcp_event_queue .*\(subscription_id=\?\)/);
    const recovery = plan(wakeSettlementSql(events.transport, true), {});
    assert.match(recovery, /SEARCH mcp_event_queue .*\(state=\?\)/);
  }));

test('an expired hold cannot renew on later batches, and only the last settlement releases work', (t) =>
  exercise(t, async ({ wake, events, post, ack, close, tick, check }) => {
    wake.start();
    events.start();
    await post(); // Stays unacknowledged throughout.
    await tick(1);
    const first = Date.now();
    const a = await post();
    const b = await post();
    await tick(2000);
    await tick(42999);
    check(first);
    await tick(1);
    const second = Date.now();
    check(first, second);

    const c = await post();
    await tick(2000);
    await ack(b);
    await tick(1);
    check(first, second); // The earlier member of this batch still needs handling.
    await close(a);
    await tick(1);
    const third = Date.now();
    check(first, second, third);

    await ack(c);
    await post();
    await tick(1999);
    check(first, second, third);
    await tick(1);
    check(first, second, third, third + 2000);
    await tick(45000);
    check(first, second, third, third + 2000);
  }));

for (const [name, delays] of [
  ['native', [30000, 60000, 120000]],
  ['events', [2000, 10000, 30000]],
]) {
  test(name + ' discards a fully handled retry without charging newer mail its backoff', (t) =>
    exercise(t, async ({ wake, events, post, ack, close, tick }) => {
      const sender = name === 'native' ? wake : events;
      const seen = [];
      sender.fetcher = async (_url, { body }) => {
        const { event_id, eventId, data, latest_seq } = JSON.parse(body);
        seen.push([event_id ?? eventId, latest_seq ?? data.latest_sequence]);
        return new Response(null, { status: seen.length <= 4 ? 503 : 200 });
      };
      sender.start();
      const a = await post();
      const b = await post();
      await tick(1);
      for (const delay of delays) await tick(delay);
      const old = seen[0][0];
      assert.deepEqual(seen, Array(4).fill([old, b.seq]));
      const newer = await post();
      await tick(2000);
      await ack(b);
      await tick(10);
      assert.equal(seen.length, 4);
      await close(a);
      await tick(1); // Retire the now-handled event.
      await tick(1);
      assert.equal(seen.length, 5);
      assert.notEqual(seen[4][0], old);
      assert.equal(seen[4][1], newer.seq);
      await tick(240000);
      assert.equal(seen.length, 5);
    }),
  );
}

for (const result of ['accepted', 'failed', 'retry-after']) {
  test(
    'settling while a callback is in flight preserves its lease and provider deadline: ' + result,
    (t) =>
      exercise(t, async ({ wake, events, post, ack, tick, check }) => {
        const release = Promise.withResolvers();
        for (const sender of [wake, events]) {
          const send = sender.fetcher;
          let first = true;
          sender.fetcher = async (...args) => {
            const response = await send(...args);
            if (!first) return response;
            first = false;
            await release.promise;
            if (result === 'accepted') return response;
            return new Response(null, {
              status: 503,
              headers: result === 'retry-after' ? { 'Retry-After': '7' } : {},
            });
          };
          sender.start();
        }
        const a = await post();
        await tick(1);
        const start = Date.now();
        try {
          await post();
          await ack(a);
          await tick(2500);
          check(start);
        } finally {
          release.resolve();
          await settle();
        }
        if (result === 'retry-after') {
          await tick(6999);
          check(start);
          await tick(1);
        } else if (result === 'failed') await tick(1);
        await tick(1);
        check(start, Date.now());
      }),
  );
}

test('upgrading preserves possible Retry-After deadlines and existing acceptance boundaries', async (t) => {
  const { db, a } = await conversationFixture(t, { beforeMigration: '0075' });
  db.prepare(`INSERT INTO native_wake_queue
    (principal_id,state,accepted_seq,batch_seq,last_http_status,next_attempt_at,updated_at)
    VALUES (?,'retrying',2,3,503,123456,'now')`).run(a.id);
  db.prepare(`INSERT INTO mcp_event_subscriptions
    (id,principal_id,binding_kind,binding_id,origin,name,url,secret,verified_at,expires_at,revision,created_at,updated_at)
    VALUES ('s',?,'token','t','https://example.test','inbox.ready','https://example.test','fixture',0,1,'r',0,0)`).run(
    a.id,
  );
  db.exec(`INSERT INTO mcp_event_queue
    (subscription_id,state,accepted_seq,batch_seq,last_http_status,next_attempt_at,updated_at)
    VALUES ('s','retrying',2,3,429,123456,0)`);
  migrate(db, 'migrations');
  for (const table of ['native_wake_queue', 'mcp_event_queue']) {
    const row = db.prepare('SELECT * FROM ' + table).get();
    assert.equal(row.previous_accepted_seq, 0);
    assert.equal(row.accepted_seq, 2);
    assert.equal(row.batch_seq, 3);
    assert.equal(row.retry_after, 123456);
    assert.equal(row.next_attempt_at, 123456);
  }
});

test('startup recovers settlement committed before the after-commit notification', (t) =>
  exercise(t, async ({ f, wake, events, post, ack, tick, check }) => {
    const old = await post();
    for (const table of ['native_wake_queue', 'mcp_event_queue']) {
      f.db
        .prepare(`UPDATE ${table} SET state='retrying',batch_seq=?,event_id='lost',attempts=2,
        next_attempt_at=? WHERE state='queued'`)
        .run(old.seq, Date.now() + 10000);
    }
    f.env.RECEIVER_WAIT = undefined;
    await ack(old);
    await post();
    const restarted = [
      new NativeWakeDispatcher(f.db, { fetcher: wake.fetcher }),
      new McpEventsService(f.db, { fetcher: events.fetcher }),
    ];
    try {
      for (const queue of restarted) queue.start();
      await tick(1);
      await tick(1);
      check(Date.now());
    } finally {
      await Promise.all(restarted.map((queue) => queue.close()));
    }
  }));

test('a provider deadline on the last allowed attempt still protects newer work', (t) =>
  exercise(t, async ({ f, wake, events, post, ack, tick, check }) => {
    for (const queue of [wake, events]) {
      const send = queue.fetcher;
      let first = true;
      queue.fetcher = async (...args) => {
        const response = await send(...args);
        if (!first) return response;
        first = false;
        return new Response(null, { status: 429, headers: { 'Retry-After': '7200' } });
      };
      queue.start();
    }
    const a = await post();
    for (const table of ['native_wake_queue', 'mcp_event_queue'])
      f.db.exec(`UPDATE ${table} SET attempts=4 WHERE state='queued'`);
    await tick(1);
    const start = Date.now();
    await ack(a);
    await post();
    await tick(2000);
    await tick(7197999);
    check(start);
    await tick(1);
    check(start, start + 7200000);
  }));

test('a failed attempt and requeue of newer mail commit together even on a storage error', (t) =>
  exercise(t, async ({ f, wake, events, post }) => {
    const a = await post();
    const b = await post();
    for (const [sender, principal] of [
      [wake, f.b.id],
      [events, f.a.id],
    ]) {
      const table = sender.transport.table;
      const row = f.db
        .prepare(`UPDATE ${table} SET state='sending',lease_id='held',batch_seq=?,event_id='old',
        attempts=5,lease_until=?,next_attempt_at=? WHERE target_seq=? RETURNING *`)
        .get(a.seq, Date.now() + 30000, Date.now() + 30000, b.seq);
      const finish = () =>
        sender.settle(
          { ...row, principal_id: principal },
          { lease: 'held', batchSeq: a.seq },
          { status: 503, retryAfter: Date.now() + 7000, error: null },
        );
      const fail = t.mock.method(sender, 'retire', () => {
        throw Error('interrupted requeue');
      });
      assert.throws(finish, /interrupted requeue/);
      const read = () => f.db.prepare(`SELECT * FROM ${table}`).get();
      assert.equal(read().state, 'sending');
      assert.equal(read().lease_id, 'held');
      fail.mock.restore();
      finish();
      assert.equal(read().state, 'queued');
      assert.equal(read().event_id, null);
      assert.equal(read().next_attempt_at, Date.now() + 7000);
    }
  }));

test('rotating a webhook key cannot discard a provider retry deadline on the same URL', (t) =>
  exercise(t, async ({ f, wake, post, tick }) => {
    let calls = 0;
    wake.fetcher = async () => {
      calls++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '7200' } });
    };
    wake.start();
    await post();
    await tick(1);
    const { provider, url } = f.db
      .prepare('SELECT provider,url FROM native_wake_targets WHERE principal_id=?')
      .get(f.b.id);
    await wake.configure(f.b.id, { provider, url, token: 'rotated-fixture-only' });
    await tick(2000);
    await tick(7197999);
    assert.equal(calls, 1);
    await tick(1);
    assert.equal(calls, 2);
  }));

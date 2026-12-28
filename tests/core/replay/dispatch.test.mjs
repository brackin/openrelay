import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite, simultaneous } from './simultaneous.mjs';

const targets = {
  webhook: 'https://example.com/wake',
  grokbot: 'https://api2.cursor.sh/automations/webhook/fixture-routine',
  claude: 'https://api.anthropic.com/v1/claude_code/routines/trig_01FIXTURE/fire',
};
const event = {
  name: 'inbox.ready',
  delivery: { mode: 'webhook', url: 'https://example.com/inbox' },
};
const subscription = {
  ...event,
  delivery: { ...event.delivery, secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
};
const context = (f) => ({ principalId: f.a.id, tokenId: 'tok_' + f.a.id, origin });

async function dispatchFixture(t, provider) {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  const calls = [];
  let challenges = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const options = {
    clock: () => Date.now(),
    async fetcher(_url, request) {
      const { challenge } = JSON.parse(request.body);
      if (challenge) {
        challenges++;
        return Response.json({ challenge });
      }
      calls.push(request);
      if (calls.length === 1) {
        started.resolve();
        await release.promise;
        throw new Error('Callback response lost');
      }
      return new Response(null, { status: 200 });
    },
  };
  const mcp = provider === 'mcp';
  const Dispatcher = mcp ? McpEventsService : NativeWakeDispatcher;
  const first = new Dispatcher(f.db, options);
  // A second instance exercises the SQL lease independently of the in-memory job map.
  const second = new Dispatcher(f.db, options);
  t.after(() => Promise.all([first.close(), second.close()]));
  const twice = simultaneous(t);
  if (mcp) await twice(() => first.subscribe(context(f), subscription));
  else
    await twice(() =>
      first.configure(f.a.id, {
        provider,
        url: targets[provider],
        token: 'sk-ant-oat01-fixture-secret-only',
      }),
    );
  assert.equal(challenges, Number(mcp));
  const mail = await f.createMessage({ to: [f.a.id] }, { key: f.owner.key });
  const table = mcp ? 'mcp_event_queue' : 'native_wake_queue';
  const row = () => f.db.prepare('SELECT * FROM ' + table).get();
  const poll = () => twice((i) => (i ? second : first).runOnce());
  return { calls, started, release, row, poll, mail, first, second, twice };
}

for (const provider of [...Object.keys(targets), 'mcp']) {
  test(
    provider + ' schedules one callback per attempt across duplicate polls and retries',
    { timeout: 5000 },
    async (t) => {
      const { calls, started, release, row, poll, mail, first, twice } = await dispatchFixture(
        t,
        provider,
      );
      const sending = poll();
      try {
        await started.promise;
        assert.equal(row().state, 'sending');
        assert.equal(row().attempts, 1);
        const eventId = row().event_id;
        assert.ok(eventId);
        assert.equal(calls.length, 1);
        const joined = twice(() => first.runOnce());
        release.resolve();
        await Promise.all([sending, joined]);
        assert.equal(calls.length, 1);

        // Claude has no request identity to deduplicate an uncertain fire.
        if (provider === 'claude') {
          t.mock.timers.tick(180000);
          await poll();
          assert.equal(row().state, 'failed');
          assert.equal(calls.length, 1);
          return;
        }
        const id = provider === 'mcp' ? 'webhook-id' : 'Idempotency-Key';
        assert.equal(row().state, 'retrying');
        t.mock.timers.tick(row().next_attempt_at - Date.now());
        await poll();
        assert.equal(calls.length, 2);
        for (const call of calls) assert.equal(call.headers[id], eventId);
        assert.equal(calls[1].body, calls[0].body);
        assert.equal(row().accepted_seq, mail.seq);
        assert.equal(row().state, 'accepted');
        assert.equal(row().lease_id, null);
        await poll();
        assert.equal(calls.length, 2);
      } finally {
        release.resolve();
        await sending;
      }
    },
  );
}

for (const provider of ['webhook', 'claude', 'mcp']) {
  test(
    provider + ' recovers an expired lease once and ignores the old callback',
    { timeout: 5000 },
    async (t) => {
      const { calls, started, release, row, first, second, twice } = await dispatchFixture(
        t,
        provider,
      );
      const sending = first.runOnce();
      try {
        await started.promise;
        t.mock.timers.tick(row().lease_until - Date.now());
        await twice(() => second.runOnce());
        if (provider === 'claude') {
          assert.equal(row().state, 'failed');
          assert.equal(calls.length, 1);
        } else {
          const id = provider === 'mcp' ? 'webhook-id' : 'Idempotency-Key';
          assert.equal(row().state, 'accepted');
          assert.equal(calls.length, 2);
          assert.equal(calls[0].headers[id], calls[1].headers[id]);
          assert.equal(calls[0].body, calls[1].body);
        }
        const recovered = row();
        release.resolve();
        await sending;
        assert.deepEqual(row(), recovered);
      } finally {
        release.resolve();
        await sending;
      }
    },
  );
}

test('replaying a disconnected MCP subscription cannot challenge its old callback again', async (t) => {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  const twice = simultaneous(t);
  let challenges = 0;
  const events = new McpEventsService(f.db, {
    clock: () => Date.now(),
    fetcher: async (_url, request) => {
      challenges++;
      return Response.json({ challenge: JSON.parse(request.body).challenge });
    },
  });
  t.after(() => events.close());
  const actor = context(f);
  const subscribe = () => events.subscribe({ ...actor, requestKey: 'connect' }, subscription);
  const initial = await subscribe();
  await twice(() => events.unsubscribe(actor, event));
  await twice(() => assert.rejects(subscribe(), { reason: 'operation_applied' }));
  await twice(() =>
    assert.rejects(
      events.subscribe({ ...actor, expected: initial._meta['openrelay/revision'] }, subscription),
      { reason: 'version_conflict' },
    ),
  );
  assert.equal((await events.status(f.a.id)).configured, false);
  assert.equal(challenges, 1);
  assert.equal(
    f.db.prepare('SELECT verification_attempts FROM mcp_event_limits').get().verification_attempts,
    1,
  );
});

test('an unsuccessful challenge leaves its operation key available for a valid retry', async (t) => {
  const f = await conversationFixture(t);
  freezeSqlite(f.db);
  const twice = simultaneous(t);
  let attempts = 0;
  const events = new McpEventsService(f.db, {
    clock: () => Date.now(),
    fetcher: async (_url, request) => {
      attempts++;
      return Response.json({
        challenge: attempts === 1 ? 'incorrect' : JSON.parse(request.body).challenge,
      });
    },
  });
  t.after(() => events.close());
  const subscribe = () => events.subscribe({ ...context(f), requestKey: 'connect' }, subscription);
  const results = await twice(() => subscribe().catch((e) => e.reason));
  assert.equal(results[0], 'challenge_failed');
  assert.ok(results[1].id);
  assert.equal((await events.status(f.a.id)).active_subscriptions, 1);
  assert.equal(attempts, 2);
});

test('duplicate deadline checks expire signing keys and warn once per incident', async (t) => {
  const { f, wake, events, calls } = await wakeFixture(t);
  freezeSqlite(f.db);
  t.after(() => Promise.all([wake.close(), events.close()]));
  const twice = simultaneous(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  wake.clock = events.clock = () => Date.now();
  await f.createMessage(
    { thread_id: 'thr_team', mentions: [f.a.id, f.b.id] },
    { key: f.owner.key },
  );
  const poll = () => twice(() => Promise.all([wake.runOnce(), events.runOnce()]));
  await poll();
  assert.equal(calls.native.length, 1);
  assert.equal(calls.events.length, 1);

  const due = Date.now() + 300001;
  f.db
    .prepare(
      'UPDATE mcp_event_subscriptions SET previous_secret=secret,previous_secret_until=?,expires_at=?',
    )
    .run(due, due);
  t.mock.timers.tick(300001);
  await poll();
  await poll();
  assert.equal(
    f.db.prepare('SELECT previous_secret FROM mcp_event_subscriptions').get().previous_secret,
    null,
  );
  assert.deepEqual(warnings.mock.calls.map((c) => JSON.parse(c.arguments[0]).code).sort(), [
    'wake_delivery_stopped',
    'wake_unhandled',
    'wake_unhandled',
  ]);
  assert.equal(calls.native.length, 1);
  assert.equal(calls.events.length, 1);
});

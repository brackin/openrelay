import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { migrate, openDatabase, tx } from '../../../server/sqlite.mjs';
import { McpEventsService, McpEventError } from '../../../server/mcp-events.mjs';
import { createWebhookFetcher } from '../../../server/webhook-fetch.mjs';

const secret = 'whsec_' + Buffer.alloc(32, 4).toString('base64');
const replacement = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const callback = 'https://callbacks.example.com/inbox';
const input = (url = callback, key = secret, extras = {}) => ({
  name: 'inbox.ready',
  arguments: {},
  delivery: { mode: 'webhook', url, secret: key },
  ...extras,
});
const unsubscribe = (url = callback) => ({
  name: 'inbox.ready',
  arguments: {},
  delivery: { mode: 'webhook', url },
});
const error = (code, reason) => (e) =>
  e instanceof McpEventError && e.code === code && (!reason || e.reason === reason);

async function fixture(t, { path = ':memory:', fetcher, pollIntervalMs } = {}) {
  const db = openDatabase(path);
  migrate(db, 'migrations');
  let stamp = Date.now() + 10000;
  const calls = [],
    clock = () => stamp;
  const standard = async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    return body.type === 'verification'
      ? Response.json({ challenge: body.challenge })
      : new Response(null, { status: 202 });
  };
  const events = new McpEventsService(db, {
    clock,
    pollIntervalMs,
    fetcher: fetcher ? (url, options) => fetcher(url, options, standard) : standard,
  });
  t.after(async () => {
    await events.close();
    db.close();
  });
  db.prepare(
    "INSERT INTO principals(id,name,kind) VALUES('owner','Owner','owner'),('a','Dot','agent'),('b','Peer','agent')",
  ).run();
  for (const id of ['owner', 'a', 'b'])
    db.prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES(?,?,?,'Fixture','access')",
    ).run('key-' + id, id, 'hash-' + id);
  db.prepare(
    "INSERT INTO threads(id,title,created_by,kind) VALUES('discussion','Fixture','owner','group')",
  ).run();
  db.prepare(
    "INSERT INTO thread_members(thread_id,principal_id) VALUES('discussion','owner'),('discussion','a'),('discussion','b')",
  ).run();
  const context = (principal = 'a', token = 'key-' + principal) => ({
    principalId: principal,
    tokenId: token,
    origin: 'https://mail.example.com',
  });
  const send = async ({ recipient = 'a', wake = 1, rollback = false } = {}) => {
    const id = 'msg_' + randomUUID().replaceAll('-', '');
    tx(db, () => {
      db.prepare(
        "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES(?,'discussion','owner','text','\"private context\"',?,?)",
      ).run(id, id, id);
      db.prepare(
        'INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT ?,seq,? FROM messages WHERE id=?',
      ).run(recipient, wake, id);
      if (rollback)
        db.prepare(
          "INSERT INTO principals(id,name,kind) VALUES('owner','Duplicate','owner')",
        ).run();
    });
    return db.prepare('SELECT id,seq FROM messages WHERE id=?').get(id) ?? null;
  };
  const row = (id) =>
    db.prepare('SELECT * FROM mcp_event_queue WHERE subscription_id=?').get(id) ?? null;
  const due = async (id) => {
    const q = await row(id);
    stamp = Math.max(stamp, (q?.next_attempt_at ?? stamp) + 1);
  };
  const ack = () =>
    db.prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a'").run();
  return {
    db,
    events,
    calls,
    clock,
    context,
    send,
    row,
    due,
    ack,
    advance: (ms) => {
      stamp += ms;
    },
  };
}
function signature(request, key = secret) {
  const { options } = request,
    stamp = options.headers['webhook-timestamp'],
    id = options.headers['webhook-id'];
  return (
    'v1,' +
    createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
      .update(`${id}.${stamp}.${options.body}`)
      .digest('base64')
  );
}

function trackCounts(t, events) {
  const pending = t.mock.method(events, 'pendingWake');
  return () => pending.mock.calls.filter((call) => call.arguments[1] === 'count').length;
}

function retryFixture(t, status) {
  return fixture(t, {
    fetcher: async (url, options, standard) => {
      const response = await standard(url, options);
      if (JSON.parse(options.body).type === 'verification') return response;
      if (status === null) throw new TypeError('Synthetic disconnect');
      return new Response(null, { status });
    },
  });
}

test('leasing an MCP wake keeps summaries warm but delivery changes still invalidate them', async (t) => {
  const { lastSummary } = await importSource("export { lastSummary } from './src/db.ts';");
  const f = await fixture(t);
  const sub = await f.events.subscribe(f.context(), input());
  let scans = 0;
  const pending = lastSummary((db) => {
    scans++;
    return db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NULL').get().n;
  });
  f.db
    .prepare('UPDATE mcp_event_subscriptions SET previous_secret=secret,previous_secret_until=?')
    .run(f.clock());
  await f.send();
  await f.due(sub.id);
  assert.equal(pending(f.db), 1);
  await f.events.runOnce();
  assert.equal(f.row(sub.id).state, 'accepted');
  assert.equal(pending(f.db), 1);
  assert.equal(scans, 1, 'a lease, quota update and acceptance change no summary data');
  f.ack();
  assert.equal(pending(f.db), 0);

  // Excluding the direct queue update must never hide a trigger's write.
  f.db.exec(`CREATE TRIGGER settle_during_dispatch AFTER UPDATE OF state ON mcp_event_queue
    WHEN NEW.state='sending' BEGIN UPDATE deliveries SET acked_at='handled' WHERE acked_at IS NULL; END`);
  await f.send();
  await f.due(sub.id);
  assert.equal(pending(f.db), 1);
  await f.events.runOnce();
  assert.equal(pending(f.db), 0);
});

test('shutdown leaves unstarted event callbacks queued without opening another connection', async (t) => {
  const f = await fixture(t);
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.due(sub.id);
  const running = f.events.runOnce();
  await f.events.close();
  await running;
  assert.equal(
    f.calls.length,
    1,
    'Only the earlier subscription verification contacted the callback',
  );
  assert.equal((await f.row(sub.id)).state, 'queued');
  assert.equal((await f.row(sub.id)).attempts, 0);
  await assert.rejects(f.events.subscribe(f.context(), input(callback + '/new')));
  assert.equal(f.calls.length, 1, 'Closing the service also prevents new callback verifications');
});

test('subscription verification is signed, idempotent and private; malformed and unauthorized inputs fail', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.events.list(f.context())).events[0].name, 'inbox.ready');
  await assert.rejects(f.events.list(f.context('owner')), error(-32001));
  for (const params of [
    input('http://callbacks.example.com'),
    input('https://127.0.0.1/'),
    input(callback, 'whsec_bad'),
    input(callback, secret, { arguments: { principal_id: 'b' } }),
    input(callback, secret, { cursor: '1' }),
    input(callback, secret, { ttlMs: -1 }),
  ])
    await assert.rejects(f.events.subscribe(f.context(), params), error(-32602));
  const first = await f.events.subscribe(f.context(), input());
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.headers['webhook-signature'], signature(f.calls[0]));
  assert.equal(f.calls[0].options.headers['X-MCP-Subscription-Id'], first.id);
  assert.equal(f.calls[0].options.redirect, 'error');
  assert.deepEqual(Object.keys(JSON.parse(f.calls[0].options.body)).sort(), ['challenge', 'type']);
  assert.equal(first.cursor, null);
  assert.equal(first.truncated, false);
  const again = await f.events.subscribe(f.context(), input());
  assert.equal(again.id, first.id);
  assert.equal(f.calls.length, 1);
  const status = await f.events.status('a');
  assert.equal(status.active_subscriptions, 1);
  for (const value of [secret, callback, 'binding_id', 'key-a'])
    assert.ok(!JSON.stringify(status).includes(value));
  assert.equal((await f.events.status('b')).configured, false);
});

test('callback challenges fail closed and verification attempts are bounded', async (t) => {
  const f = await fixture(t, {
    fetcher: async () => Response.json({ challenge: 'not-the-challenge' }),
  });
  for (let i = 0; i < 20; i++)
    await assert.rejects(
      f.events.subscribe(f.context(), input()),
      error(-32015, 'challenge_failed'),
    );
  await assert.rejects(f.events.subscribe(f.context(), input()), error(-32015, 'rate_limited'));
  assert.equal((await f.events.status('a')).configured, false);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM mcp_event_queue').get().n, 0);
});

test('a callback that never answers verification reports a timeout', async (t) => {
  const silent = createWebhookFetcher({ lookup: () => new Promise(() => {}) });
  const f = await fixture(t, { fetcher: (url, options) => silent(url, options) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refused = assert.rejects(
    f.events.subscribe(f.context(), input()),
    error(-32015, 'timeout'),
  );
  await new Promise(setImmediate);
  t.mock.timers.tick(10000);
  await refused;
});

test('delivery intent is atomic, recipient-scoped and coalesced without leaking message content or acknowledging mail', async (t) => {
  const f = await fixture(t);
  await f.send({ wake: 0 });
  await f.send({ recipient: 'b' });
  const sub = await f.events.subscribe(f.context(), input());
  assert.equal((await f.row(sub.id)).state, 'idle');
  await assert.rejects(f.send({ rollback: true }));
  assert.equal((await f.row(sub.id)).state, 'idle');
  const first = await f.send(),
    latest = await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 2);
  const sent = f.calls[1],
    event = JSON.parse(sent.options.body);
  assert.deepEqual(event.data, {
    pending_count: 2,
    latest_message_id: latest.id,
    latest_sequence: latest.seq,
  });
  assert.equal(event.name, 'inbox.ready');
  assert.equal(event.cursor, null);
  assert.ok(!sent.options.body.includes('private context'));
  assert.equal(sent.options.headers['webhook-id'], event.eventId);
  assert.equal(sent.options.headers['webhook-signature'], signature(sent));
  assert.equal((await f.row(sub.id)).accepted_seq, latest.seq);
  assert.equal((await f.events.status('a')).pending_count, 2);
  assert.equal(
    f.db.prepare('SELECT acked_at FROM deliveries WHERE message_seq=?').get(first.seq).acked_at,
    null,
  );
  await f.events.runOnce();
  assert.equal(f.calls.length, 2);
  f.advance(300001);
  assert.equal((await f.events.status('a')).subscriptions[0].stalled, true);
  await f.ack();
  assert.equal((await f.events.status('a')).subscriptions[0].state, 'idle');
});

test('verification and owner retries schedule pending mail immediately, subject to cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const challenge = Promise.withResolvers();
  const f = await fixture(t, {
    pollIntervalMs: 60000,
    fetcher: async (url, options, standard) => {
      if (JSON.parse(options.body).type === 'verification') await challenge.promise;
      return standard(url, options);
    },
  });
  const tick = async (ms) => {
    f.advance(ms);
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  f.events.start();
  await tick(1);
  const subscribing = f.events.subscribe(f.context(), input());
  const message = await f.send();
  f.events.onMessage();
  await tick(1);
  assert.equal(f.calls.length, 0, 'No delivery while the challenge is outstanding');
  challenge.resolve();
  const sub = await subscribing;
  assert.equal(f.row(sub.id).next_attempt_at, f.clock());
  await tick(1);
  assert.equal(f.row(sub.id).accepted_seq, message.seq);
  assert.equal(f.calls.length, 2);

  const cooldown = f.row(sub.id).cooldown_until;
  await tick(1500);
  await f.events.retry('a');
  assert.equal(f.row(sub.id).next_attempt_at, cooldown);
  await tick(499);
  assert.equal(f.calls.length, 2);
  await tick(1);
  assert.equal(f.calls.length, 3);
  await tick(2001);
  await f.events.retry('a', sub.id);
  await tick(1);
  assert.equal(f.calls.length, 4, 'An eligible retry need not wait for a safety poll');
});

test('pending attention is signaled on first activation, while refresh does not create duplicate wakes', async (t) => {
  const f = await fixture(t);
  const pending = await f.send();
  const sub = await f.events.subscribe(f.context(), input());
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal((await f.row(sub.id)).accepted_seq, pending.seq);
  await f.events.subscribe(f.context(), input());
  await f.events.runOnce();
  assert.equal(f.calls.length, 2);
  await f.events.retry('a', sub.id);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 3);
  assert.notEqual(
    JSON.parse(f.calls[1].options.body).eventId,
    JSON.parse(f.calls[2].options.body).eventId,
  );
  assert.equal(
    f.db.prepare("SELECT delivery_attempts FROM mcp_event_limits WHERE principal_id='a'").get()
      .delivery_attempts,
    2,
  );
});

test('eight subscriptions share one count across dispatch waves until a delivery changes', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 8; i++) await f.events.subscribe(f.context(), input(callback + '/' + i));
  const first = await f.send();
  const latest = await f.send();
  const counts = trackCounts(t, f.events);
  await f.events.runOnce();
  await f.events.runOnce();
  assert.equal(counts(), 1);
  const events = f.calls.slice(8).map((call) => JSON.parse(call.options.body));
  assert.equal(new Set(events.map((event) => event.eventId)).size, 8);
  assert.ok(events.every((event) => event.data.pending_count === 2));
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(first.seq);
  assert.equal(f.events.batchCount('a', latest.seq), 1);
  assert.equal(f.events.batchCount('b', latest.seq), 0);
  assert.equal(f.events.batchCount('a', latest.seq), 1);
  assert.equal(f.events.batchCount('a', first.seq), 0);
  f.db.exec('BEGIN');
  try {
    f.ack();
    assert.equal(f.events.batchCount('a', latest.seq), 0);
  } finally {
    f.db.exec('ROLLBACK');
  }
  assert.equal(f.events.batchCount('a', latest.seq), 1);
});

test('held follow-ups skip counts while status stays current and the next event reflects ACKs', async (t) => {
  const f = await fixture(t);
  const sub = await f.events.subscribe(f.context(), input());
  const first = await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  const second = await f.send();
  const counts = trackCounts(t, f.events);
  for (let i = 0; i < 3; i++) {
    await f.due(sub.id);
    await f.events.runOnce();
    const row = f.row(sub.id);
    assert.equal(row.state, 'queued');
    assert.equal(row.accepted_seq, first.seq);
    assert.equal(row.target_seq, second.seq);
    assert.equal(row.attempts, 0);
    assert.equal(row.next_attempt_at, f.clock() + 1000);
  }
  assert.equal(f.calls.length, 2);
  assert.equal(counts(), 0);
  const status = await f.events.status('a');
  assert.equal(status.pending_count, 2);
  assert.equal(status.subscriptions[0].pending_count, 2);
  assert.equal(counts(), 1);
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(first.seq);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(counts(), 2);
  assert.deepEqual(JSON.parse(f.calls[2].options.body).data, {
    pending_count: 1,
    latest_message_id: second.id,
    latest_sequence: second.seq,
  });
});

test('transport retry keeps event bytes and identity while signing afresh; newer work waits for its own batch', async (t) => {
  let attempts = 0;
  const f = await fixture(t, {
    fetcher: async (url, opts, standard) => {
      if (JSON.parse(opts.body).type === 'verification') return standard(url, opts);
      await standard(url, opts);
      attempts++;
      return new Response(null, {
        status: attempts === 1 ? 503 : 204,
        headers: { 'Retry-After': '7' },
      });
    },
  });
  const sub = await f.events.subscribe(f.context(), input());
  const first = await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal((await f.row(sub.id)).state, 'retrying');
  const old = await f.row(sub.id);
  const second = await f.send();
  assert.equal((await f.row(sub.id)).next_attempt_at, old.next_attempt_at);
  await f.events.retry('a', sub.id);
  const unchanged = await f.row(sub.id);
  for (const field of ['event_id', 'event_body', 'batch_seq', 'attempts', 'next_attempt_at'])
    assert.equal(unchanged[field], old[field]);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls[1].options.body, f.calls[2].options.body);
  assert.notEqual(
    f.calls[1].options.headers['webhook-timestamp'],
    f.calls[2].options.headers['webhook-timestamp'],
  );
  assert.equal((await f.row(sub.id)).accepted_seq, first.seq);
  assert.equal((await f.row(sub.id)).target_seq, second.seq);
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(first.seq);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal((await f.row(sub.id)).accepted_seq, second.seq);
});

test('partial ACK refreshes a rate-limited event but preserves an uncertain signed retry', async (t) => {
  for (const status of [429, 503, 408, null]) {
    const f = await retryFixture(t, status);
    const sub = await f.events.subscribe(f.context(), input());
    const first = await f.send(),
      handled = await f.send();
    await f.due(sub.id);
    await f.events.runOnce();
    const later = await f.send();
    f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(handled.seq);
    const counts = trackCounts(t, f.events);
    await f.due(sub.id);
    await f.events.runOnce();
    assert.equal(counts(), status === 429 ? 1 : 0);
    const [, original, retry] = f.calls;
    assert.equal(retry.options.headers['webhook-signature'], signature(retry));
    assert.ok(!retry.options.body.includes('private context'));
    const row = await f.row(sub.id);
    assert.equal(row.attempts, 2);
    assert.equal(row.target_seq, later.seq);
    assert.equal(row.batch_seq, handled.seq);
    if (status !== 429) assert.equal(retry.options.body, original.options.body);
    else {
      const event = JSON.parse(retry.options.body);
      assert.notEqual(event.eventId, JSON.parse(original.options.body).eventId);
      assert.deepEqual(event.data, {
        pending_count: 1,
        latest_message_id: first.id,
        latest_sequence: first.seq,
      });
    }
  }
});

test('an unchanged first 429 keeps its event and a later 429 cannot refresh it after a partial ACK', async (t) => {
  const f = await retryFixture(t, 429);
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  const batch = await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  const later = await f.send();
  const counts = trackCounts(t, f.events);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(counts(), 1);
  assert.equal(f.calls[2].options.body, f.calls[1].options.body);
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(batch.seq);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(counts(), 1);
  assert.equal(f.calls[3].options.body, f.calls[1].options.body);
  assert.equal(f.row(sub.id).batch_seq, batch.seq);
  assert.equal(f.row(sub.id).target_seq, later.seq);
});

test('ACK before retry cancels stale delivery and terminal responses never retry', async (t) => {
  let response = 503;
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      const result = await standard(url, options);
      return JSON.parse(options.body).type === 'verification'
        ? result
        : new Response(null, { status: response });
    },
  });
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  await f.ack();
  const counts = trackCounts(t, f.events);
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(counts(), 0);
  assert.equal(f.calls.length, 2);
  assert.equal((await f.row(sub.id)).state, 'idle');
  for (const status of [410, 413, 302]) {
    response = status;
    await f.send();
    await f.due(sub.id);
    await f.events.runOnce();
    const count = f.calls.length;
    assert.equal((await f.row(sub.id)).state, 'failed');
    f.advance(100000);
    await f.events.runOnce();
    assert.equal(f.calls.length, count);
  }
});

test('bounded failures and per-agent hourly quota survive explicit retry and multiple subscriptions', async (t) => {
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      const result = await standard(url, options);
      return JSON.parse(options.body).type === 'verification'
        ? result
        : new Response(null, { status: 503 });
    },
  });
  const a = await f.events.subscribe(f.context(), input()),
    b = await f.events.subscribe(f.context(), input(callback + '/other'));
  await f.send();
  for (let i = 0; i < 5; i++) {
    await f.due(a.id);
    await f.due(b.id);
    await f.events.runOnce();
  }
  assert.equal((await f.row(a.id)).state, 'failed');
  assert.equal((await f.row(b.id)).state, 'failed');
  f.db
    .prepare(
      "UPDATE mcp_event_limits SET delivery_window_start=?,delivery_attempts=120 WHERE principal_id='a'",
    )
    .run(f.clock());
  await f.events.retry('a');
  const counts = trackCounts(t, f.events);
  await f.due(a.id);
  await f.events.runOnce();
  assert.equal(counts(), 0);
  assert.equal((await f.row(a.id)).state, 'rate_limited');
  assert.equal((await f.row(b.id)).state, 'rate_limited');
  assert.equal(
    f.db.prepare("SELECT delivery_attempts FROM mcp_event_limits WHERE principal_id='a'").get()
      .delivery_attempts,
    120,
  );
});

test('unsubscribe, ownership, expiry and disabled identities cannot leak delivery to another connection', async (t) => {
  const f = await fixture(t);
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES('a-other','a','other-hash','Other connection','access')",
    )
    .run();
  const sub = await f.events.subscribe(f.context(), input(callback, secret, { ttlMs: 1 }));
  assert.equal(Date.parse(sub.refreshBefore) - f.clock(), 60000);
  await assert.rejects(f.events.subscribe(f.context('a', 'a-other'), input()), error(-32001));
  await assert.rejects(
    f.events.unsubscribe(f.context('a', 'a-other'), unsubscribe()),
    error(-32001),
  );
  await f.events.unsubscribe(f.context('b'), unsubscribe());
  assert.equal((await f.events.status('a')).active_subscriptions, 1);
  await f.send();
  f.advance(60001);
  await f.events.runOnce();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.events.status('a')).subscriptions[0].state, 'expired');
  await f.events.subscribe(f.context(), input());
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 3);
  await f.events.unsubscribe(f.context(), unsubscribe());
  await f.events.unsubscribe(f.context(), unsubscribe());
  assert.equal(await f.row(sub.id), null);
  await f.events.subscribe(f.context(), input());
  f.db.prepare("UPDATE principals SET active=0 WHERE id='a'").run();
  assert.equal((await f.events.status('a')).configured, false);
  assert.equal(
    f.db.prepare("SELECT COUNT(*) n FROM mcp_event_subscriptions WHERE principal_id='a'").get().n,
    0,
  );
});

test('signing-key rotation verifies the replacement and signs pending events with both keys for a bounded window', async (t) => {
  const f = await fixture(t);
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.events.subscribe(f.context(), input(callback, replacement));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].options.headers['webhook-signature'], signature(f.calls[1], replacement));
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(
    f.calls[2].options.headers['webhook-signature'],
    signature(f.calls[2], replacement) + ' ' + signature(f.calls[2], secret),
  );
  f.advance(300001);
  await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls[3].options.headers['webhook-signature'], signature(f.calls[3], replacement));
  assert.equal(
    f.db.prepare('SELECT previous_secret FROM mcp_event_subscriptions WHERE id=?').get(sub.id)
      .previous_secret,
    null,
  );
});

test('a replacement signing key restarts deliveries that failed with the old one', async (t) => {
  let status = 401;
  const f = await fixture(t, {
    fetcher: (url, options, standard) =>
      JSON.parse(options.body).type === 'verification'
        ? standard(url, options)
        : new Response(null, { status }),
  });
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.row(sub.id).state, 'failed');
  status = 202;
  f.advance(5000);
  await f.events.subscribe(f.context(), input(callback, replacement));
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.row(sub.id).state, 'accepted');
});

test('OAuth subscriptions survive rotating access tokens and stop on grant or parent-key revocation', async (t) => {
  const f = await fixture(t),
    expiry = new Date(f.clock() + 30 * 86400000).toISOString();
  f.db
    .prepare(
      "INSERT INTO mcp_oauth_clients(id,name,redirect_uris,created_at) VALUES('client','Dot','[]','now')",
    )
    .run();
  f.db
    .prepare(
      "INSERT INTO mcp_oauth_grants(id,client_id,principal_id,resource,parent_token_id,created_at,expires_at) VALUES('grant','client','a','https://mail.example.com/mcp','key-a','now',?)",
    )
    .run(expiry);
  for (const id of ['access-one', 'access-two']) {
    f.db
      .prepare(
        "INSERT INTO tokens(id,principal_id,hash,label,kind,parent_id,expires_at) VALUES(?,'a',?,'MCP','access','key-a',?)",
      )
      .run(id, id, expiry);
    f.db.prepare("INSERT INTO mcp_oauth_access(token_id,grant_id) VALUES(?,'grant')").run(id);
  }
  const sub = await f.events.subscribe(f.context('a', 'access-one'), input());
  f.db.prepare("UPDATE tokens SET revoked_at='rotated' WHERE id='access-one'").run();
  assert.equal((await f.events.subscribe(f.context('a', 'access-two'), input())).id, sub.id);
  await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 2);
  await f.send();
  f.db.prepare("UPDATE tokens SET revoked_at='owner revoked' WHERE id='key-a'").run();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 2);
  assert.equal((await f.events.status('a')).subscriptions[0].state, 'revoked');
});

test('an unrelated MCP callback can finish while the first subscription is still sending', async (t) => {
  const held = Promise.withResolvers();
  let attempts = 0;
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      if (url !== callback || JSON.parse(options.body).type === 'verification')
        return standard(url, options);
      attempts++;
      return held.promise;
    },
  });
  const first = await f.events.subscribe(f.context(), input());
  const peer = await f.events.subscribe(f.context('b'), input(callback + '/peer'));
  await f.send();
  await f.due(first.id);
  const started = f.events.runOnce();
  const polls = [started];
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    await f.send({ recipient: 'b' });
    await f.due(peer.id);
    polls.push(f.events.runOnce(), f.events.runOnce());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.row(first.id).state, 'sending');
    assert.equal(f.row(peer.id).state, 'accepted');
    assert.equal(attempts, 1);
    assert.equal(
      f.calls.filter((call) => JSON.parse(call.options.body).type !== 'verification').length,
      1,
    );
  } finally {
    held.resolve(new Response(null, { status: 202 }));
    await Promise.all(polls);
  }
  assert.equal(f.row(first.id).state, 'accepted');
});

async function heldCallbacks(t) {
  const calls = [];
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      if (JSON.parse(options.body).type === 'verification' || url.endsWith('/peer'))
        return standard(url, options);
      calls.push({ url, options });
      await new Promise((resolve) =>
        options.signal.addEventListener('abort', resolve, { once: true }),
      );
      // A late success after cancellation cannot settle a new lease.
      return new Response(null, { status: 202 });
    },
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { ...f, held: calls, flush };
}

test('disconnected or revoked callbacks release every slot for a healthy subscription', async (t) => {
  const f = await heldCallbacks(t);
  const stale = [];
  for (let i = 0; i < 4; i++)
    stale.push(await f.events.subscribe(f.context(), input(callback + '/' + i)));
  const peer = await f.events.subscribe(f.context('b'), input(callback + '/peer'));
  await f.send();
  f.events.tick();
  await f.flush();
  assert.equal(f.held.length, 4);
  const left = () => f.held.filter(({ options }) => !options.signal.aborted).length;
  await assert.rejects(
    f.events.disconnect('a', null, () => {
      throw Error('stale');
    }),
    /stale/,
  );
  assert.equal(left(), 4);
  await f.events.unsubscribe(f.context(), unsubscribe(callback + '/0'));
  assert.equal(left(), 3);
  await f.events.disconnect('a', stale[1].id);
  assert.equal(left(), 2);
  f.db.prepare("UPDATE tokens SET revoked_at='revoked' WHERE id='key-a'").run();
  await f.send({ recipient: 'b' });
  f.events.tick();
  await f.flush();
  assert.equal(left(), 0);
  assert.equal(f.row(stale[2].id).state, 'revoked');
  assert.equal(f.row(stale[3].id).state, 'revoked');
  assert.equal(f.row(peer.id).state, 'accepted');
  assert.equal(
    f.db.prepare("SELECT delivery_attempts FROM mcp_event_limits WHERE principal_id='a'").get()
      .delivery_attempts,
    4,
  );
});

test('a held callback releases its slot when its token expires without a database write', async (t) => {
  const f = await heldCallbacks(t);
  f.db
    .prepare("UPDATE tokens SET expires_at=? WHERE id='key-a'")
    .run(new Date(f.clock() + 3000).toISOString());
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  f.events.tick();
  await f.flush();
  const { signal } = f.held[0].options;
  // Let maintenance observe the lease. Only the clock changes on the next poll.
  f.advance(2999);
  f.events.tick();
  await f.flush();
  assert.equal(signal.aborted, false);
  f.advance(1);
  f.events.tick();
  await f.flush();
  assert.equal(signal.aborted, true);
  assert.equal(f.row(sub.id).state, 'revoked');
  assert.equal(f.row(sub.id).lease_id, null);
  assert.equal(f.held.length, 1);
});

test('only committed key rotation cancels the old delivery and preserves its event and cooldown', async (t) => {
  const f = await heldCallbacks(t);
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  f.events.tick();
  await f.flush();
  const first = f.row(sub.id);
  const { signal } = f.held[0].options;
  await f.events.subscribe(f.context(), input());
  assert.equal(signal.aborted, false, 'ordinary renewal keeps the delivery');
  await f.events.subscribe(f.context(), input(callback, replacement));
  assert.equal(signal.aborted, true);
  await f.flush();
  const queued = f.row(sub.id);
  assert.equal(queued.state, 'queued');
  assert.equal(queued.next_attempt_at, first.cooldown_until);
  assert.equal(queued.attempts, 1);
  f.advance(1999);
  f.events.tick();
  await f.flush();
  assert.equal(f.held.length, 1);
  f.advance(1);
  f.events.tick();
  await f.flush();
  assert.equal(f.held.length, 2);
  assert.equal(f.held[1].options.body, f.held[0].options.body);
  assert.equal(f.held[1].options.headers['webhook-id'], first.event_id);
  assert.equal(
    f.held[1].options.headers['webhook-signature'],
    signature(f.held[1], replacement) + ' ' + signature(f.held[1], secret),
  );
  assert.equal(f.row(sub.id).attempts, 2);
  await f.events.disconnect('a');
  assert.equal(f.held[1].options.signal.aborted, true);
});

test('leases prevent duplicate dispatch and disconnect invalidates an in-flight result', async (t) => {
  let finish, started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      if (JSON.parse(options.body).type === 'verification') return standard(url, options);
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  const other = new McpEventsService(f.db, {
    clock: f.clock,
    fetcher: () => {
      throw Error('duplicate');
    },
  });
  t.after(() => other.close());
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.due(sub.id);
  const running = f.events.runOnce();
  await entered;
  await other.runOnce();
  assert.equal((await f.row(sub.id)).attempts, 1);
  await f.events.disconnect('a', sub.id);
  finish(new Response(null, { status: 204 }));
  await running;
  assert.equal(await f.row(sub.id), null);
  assert.equal((await f.events.status('a')).configured, false);
});

test('a restart recovers an expired lease with the same durable event bytes and recipient', async (t) => {
  const directory = await tempDirectory(t, 'apc-events-');
  const path = join(directory, 'store.sqlite'),
    f = await fixture(t, { path });
  const sub = await f.events.subscribe(f.context(), input());
  const message = await f.send();
  const body = JSON.stringify({
    eventId: 'evt_restarted',
    name: 'inbox.ready',
    timestamp: new Date(f.clock()).toISOString(),
    data: { pending_count: 1, latest_message_id: message.id, latest_sequence: message.seq },
    cursor: null,
  });
  f.db
    .prepare(
      "UPDATE mcp_event_queue SET state='sending',batch_seq=?,event_id='evt_restarted',event_body=?,attempts=1,lease_id='dead',lease_until=?,next_attempt_at=? WHERE subscription_id=?",
    )
    .run(message.seq, body, f.clock() + 30000, f.clock() + 30000, sub.id);
  const reopened = openDatabase(path),
    calls = [],
    service = new McpEventsService(reopened, {
      clock: f.clock,
      fetcher: async (_url, options) => {
        calls.push(options);
        return new Response(null, { status: 200 });
      },
    });
  t.after(async () => {
    await service.close();
    reopened.close();
  });
  await service.runOnce();
  assert.equal(calls.length, 0);
  f.advance(30001);
  const counts = trackCounts(t, service);
  await service.runOnce();
  assert.equal(counts(), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, body);
  assert.equal(calls[0].headers['webhook-id'], 'evt_restarted');
});

test('recovery retires a handled fifth attempt without stranding new mail or resetting cooldown and quota', async (t) => {
  const directory = await tempDirectory(t, 'apc-events-handled-');
  const path = join(directory, 'store.sqlite'),
    f = await fixture(t, { path });
  const sub = await f.events.subscribe(f.context(), input()),
    old = await f.send();
  const oldBody = JSON.stringify({
    eventId: 'evt_handled_before_restart',
    name: 'inbox.ready',
    data: { latest_sequence: old.seq },
  });
  const cooldown = f.clock() + 90000,
    windowStart = f.clock();
  f.db
    .prepare(`UPDATE mcp_event_queue SET state='sending',batch_seq=?,event_id='evt_handled_before_restart',
    event_body=?,attempts=5,lease_id='dead-process',lease_until=?,next_attempt_at=?,cooldown_until=? WHERE subscription_id=?`)
    .run(old.seq, oldBody, f.clock() + 30000, f.clock() + 30000, cooldown, sub.id);
  f.db
    .prepare(
      "UPDATE mcp_event_limits SET delivery_window_start=?,delivery_attempts=120 WHERE principal_id='a'",
    )
    .run(windowStart);
  await f.events.close();
  await f.ack();
  const latest = await f.send();
  const reopened = openDatabase(path),
    calls = [];
  const service = new McpEventsService(reopened, {
    clock: f.clock,
    fetcher: async (_url, options) => {
      calls.push(options);
      return new Response(null, { status: 202 });
    },
  });
  t.after(async () => {
    await service.close();
    reopened.close();
  });

  await service.runOnce();
  assert.equal(
    (await f.row(sub.id)).attempts,
    5,
    'the expired process still owns its unexpired lease',
  );
  f.advance(30001);
  const counts = trackCounts(t, service);
  await service.runOnce();
  assert.equal(counts(), 0);
  const retired = await f.row(sub.id);
  assert.equal(retired.state, 'queued');
  assert.equal(retired.attempts, 0);
  for (const field of ['batch_seq', 'event_id', 'event_body', 'lease_id', 'lease_until'])
    assert.equal(retired[field], null);
  assert.equal(retired.target_seq, latest.seq);
  assert.equal(retired.next_attempt_at, cooldown);
  assert.equal(calls.length, 0);
  assert.equal(
    f.db.prepare("SELECT delivery_attempts FROM mcp_event_limits WHERE principal_id='a'").get()
      .delivery_attempts,
    120,
  );

  await f.due(sub.id);
  await service.runOnce();
  assert.equal((await f.row(sub.id)).state, 'rate_limited');
  assert.equal(calls.length, 0);
  assert.equal((await f.row(sub.id)).next_attempt_at, windowStart + 3600000);
  await f.due(sub.id);
  await service.runOnce();
  assert.equal(calls.length, 1);
  const event = JSON.parse(calls[0].body);
  assert.notEqual(event.eventId, 'evt_handled_before_restart');
  assert.deepEqual(event.data, {
    pending_count: 1,
    latest_message_id: latest.id,
    latest_sequence: latest.seq,
  });
  assert.equal((await f.row(sub.id)).accepted_seq, latest.seq);
  assert.equal(
    f.db.prepare("SELECT delivery_attempts FROM mcp_event_limits WHERE principal_id='a'").get()
      .delivery_attempts,
    1,
  );
  assert.equal(
    f.db
      .prepare("SELECT acked_at FROM deliveries WHERE message_seq=? AND recipient_id='a'")
      .get(latest.seq).acked_at,
    null,
  );
  await service.runOnce();
  assert.equal(calls.length, 1);
});

test('owner disconnect waits for an in-flight verification and cannot be undone by it', async (t) => {
  let finish, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      const body = JSON.parse(options.body);
      entered();
      return new Promise((resolve) => {
        finish = () => resolve(Response.json({ challenge: body.challenge }));
      });
    },
  });
  const subscribing = f.events.subscribe(f.context(), input());
  await started;
  const disconnecting = f.events.disconnect('a');
  finish();
  await subscribing;
  await disconnecting;
  assert.equal((await f.events.status('a')).active_subscriptions, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM mcp_event_queue').get().n, 0);
});

test('callback verification preserves same-agent order without blocking other agents', async (t) => {
  const { promise: started, resolve: entered } = Promise.withResolvers();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      if (url === callback) {
        entered();
        await gate;
      }
      return standard(url, options);
    },
  });
  const subscribing = f.events.subscribe(f.context('a'), input());
  await started;
  let sameAgentDone = false,
    otherAgentDone = false;
  const disconnecting = f.events.disconnect('a').then((result) => {
    sameAgentDone = true;
    return result;
  });
  const other = f.events
    .subscribe(f.context('b'), input(callback + '/peer'))
    .then(async (result) => {
      await f.events.retry('b', result.id);
      const status = await f.events.disconnect('b', result.id);
      otherAgentDone = true;
      return status;
    });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sameAgentDone, false, 'Disconnect must follow this agent’s pending subscription');
    assert.equal(
      otherAgentDone,
      true,
      'An unrelated agent can subscribe, retry and disconnect while verification waits',
    );
  } finally {
    release();
    await Promise.allSettled([subscribing, disconnecting, other]);
  }
  assert.equal((await disconnecting).configured, false);
  assert.equal(
    (await f.events.status('a')).configured,
    false,
    'The earlier subscription cannot undo a later disconnect',
  );
  assert.equal((await other).configured, false);
});

test('shutdown aborts and awaits every agent mutation chain, without starting queued verification', async (t) => {
  const gates = new Map(),
    entered = new Map(),
    started = new Map(),
    aborted = [];
  for (const id of ['a', 'b'])
    started.set(
      id,
      new Promise((resolve) => {
        entered.set(id, resolve);
      }),
    );
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      const id = url.endsWith('/peer') ? 'b' : 'a';
      options.signal.addEventListener(
        'abort',
        () => {
          aborted.push(id);
        },
        { once: true },
      );
      const pending = new Promise((resolve) => {
        gates.set(id, resolve);
      });
      entered.get(id)();
      await pending;
      return standard(url, options);
    },
  });
  const mutations = [
    f.events.subscribe(f.context('a'), input()),
    f.events.subscribe(f.context('b'), input(callback + '/peer')),
  ];
  // Install rejection handlers before close can reject queued or active work.
  const outcomes = mutations.map((promise) =>
    promise.then(
      (value) => ({ value }),
      (error) => ({ error }),
    ),
  );
  await Promise.all(started.values());
  const queued = f.events.subscribe(f.context('a'), input(callback + '/later')).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  let closed = false;
  const closing = f.events.close().then(() => {
    closed = true;
  });
  try {
    assert.deepEqual(aborted.sort(), ['a', 'b']);
    gates.get('a')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false, 'Shutdown must still await the other agent’s verification cleanup');
    assert.match((await queued).error.message, /closing/);
  } finally {
    for (const release of gates.values()) release();
    await Promise.all([...outcomes, queued, closing]);
  }
  assert.equal(f.calls.length, 2, 'The queued callback never opens a connection during shutdown');
  assert.equal(f.events.serial.size, 0, 'Settled per-agent chains must be released');
  await assert.rejects(f.events.disconnect('b'), /closing/);
});

test('revocation during callback verification cannot create a subscription', async (t) => {
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      f.db
        .prepare("UPDATE tokens SET revoked_at='revoked during verification' WHERE id='key-a'")
        .run();
      return Response.json({ challenge: JSON.parse(options.body).challenge });
    },
  });
  await assert.rejects(f.events.subscribe(f.context(), input()), error(-32001));
  assert.equal((await f.events.status('a')).configured, false);
});

test('blocked callback destinations become terminal without repeated attempts', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    fetcher: async (url, options, standard) => {
      if (JSON.parse(options.body).type === 'verification') return standard(url, options);
      calls++;
      throw Object.assign(new Error('not exposed'), { code: 'destination_blocked' });
    },
  });
  const sub = await f.events.subscribe(f.context(), input());
  await f.send();
  await f.due(sub.id);
  await f.events.runOnce();
  assert.equal((await f.row(sub.id)).state, 'failed');
  f.advance(60000);
  await f.events.runOnce();
  assert.equal(calls, 1);
});

for (const mode of ['expiry', 'disconnect', 'expiry during the POST']) {
  test(
    'MCP preserves Retry-After across ' + mode + ' even when the queue is replaced',
    async (t) => {
      const calls = [];
      const f = await fixture(t, {
        fetcher: async (url, options, standard) => {
          if (JSON.parse(options.body).type === 'verification') return standard(url, options);
          calls.push(url);
          if (calls.length > 1) return new Response(null, { status: 202 });
          if (mode === 'expiry during the POST') f.advance(61000);
          return new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
        },
      });
      const { id } = await f.events.subscribe(
        f.context(),
        input(callback, secret, { ttlMs: 60000 }),
      );
      await f.send();
      await f.events.runOnce();
      const deadline = f.clock() + 90000;
      assert.equal(f.row(id).retry_after, deadline);
      if (mode === 'disconnect') await f.events.disconnect('a', id);
      if (mode !== 'expiry during the POST') f.advance(61000);
      const other = callback + '/other';
      await f.events.subscribe(f.context(), input(other));
      assert.equal(f.row(id), null, 'the expired callback and its payload must be gone');
      await f.events.runOnce();
      assert.deepEqual(calls, [callback, other]);
      if (mode === 'disconnect') f.ack();
      await f.events.subscribe(f.context(), input());
      if (mode === 'disconnect') {
        assert.equal(f.row(id).state, 'idle');
        await f.events.unsubscribe(f.context(), unsubscribe(other));
        await f.send();
      }
      assert.equal(f.row(id).next_attempt_at, deadline);
      f.advance(deadline - f.clock() - 1);
      await f.events.runOnce();
      assert.deepEqual(calls, [callback, other]);
      f.advance(1);
      await f.events.runOnce();
      assert.deepEqual(calls, [callback, other, callback]);
    },
  );
}

test('expired subscriptions release quota and their private queued state on the next subscription request', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 8; i++)
    await f.events.subscribe(f.context(), input(callback + '/' + i, secret, { ttlMs: 60000 }));
  await assert.rejects(
    f.events.subscribe(f.context(), input(callback + '/ninth')),
    error(-32000, 'subscription_limit'),
  );
  await f.send();
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM mcp_event_queue').get().n, 8);
  f.advance(60001);
  await f.events.subscribe(f.context(), input(callback + '/new'));
  assert.equal((await f.events.status('a')).active_subscriptions, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM mcp_event_subscriptions').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM mcp_event_queue').get().n, 1);
});

test('a replacement OAuth grant can reclaim a revoked callback but cannot replace an active connection', async (t) => {
  const f = await fixture(t),
    expiry = new Date(f.clock() + 86400000).toISOString();
  f.db
    .prepare(
      "INSERT INTO mcp_oauth_clients(id,name,redirect_uris,created_at) VALUES('client','Dot','[]','now')",
    )
    .run();
  for (const name of ['first', 'second']) {
    f.db
      .prepare(
        "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES(?,'a',?,'Parent','access')",
      )
      .run('parent-' + name, 'parent-hash-' + name);
    f.db
      .prepare(
        "INSERT INTO mcp_oauth_grants(id,client_id,principal_id,resource,parent_token_id,created_at,expires_at) VALUES(?,'client','a','https://mail.example.com/mcp',?,'now',?)",
      )
      .run('grant-' + name, 'parent-' + name, expiry);
    f.db
      .prepare(
        "INSERT INTO tokens(id,principal_id,hash,label,kind,parent_id,expires_at) VALUES(?,'a',?,'Access','access',?,?)",
      )
      .run('access-' + name, 'access-hash-' + name, 'parent-' + name, expiry);
    f.db
      .prepare('INSERT INTO mcp_oauth_access(token_id,grant_id) VALUES(?,?)')
      .run('access-' + name, 'grant-' + name);
  }
  const old = await f.events.subscribe(f.context('a', 'access-first'), input());
  await assert.rejects(f.events.subscribe(f.context('a', 'access-second'), input()), error(-32001));
  await assert.rejects(
    f.events.unsubscribe(f.context('a', 'access-second'), unsubscribe()),
    error(-32001),
  );
  await f.send();
  f.db
    .prepare("UPDATE mcp_oauth_grants SET revoked_at='disconnected' WHERE id='grant-first'")
    .run();
  const current = await f.events.subscribe(f.context('a', 'access-second'), input());
  assert.equal(current.id, old.id);
  assert.equal(
    f.db.prepare('SELECT binding_id FROM mcp_event_subscriptions WHERE id=?').get(current.id)
      .binding_id,
    'grant-second',
  );
  assert.equal((await f.events.status('a')).active_subscriptions, 1);
  await f.due(current.id);
  await f.events.runOnce();
  assert.equal(f.calls.length, 3);
});

test('late unsubscribe and key rotation cannot remove a replacement callback', async (t) => {
  const f = await fixture(t);
  const sub = await f.events.subscribe({ ...f.context(), requestKey: 'first' }, input());
  const before = sub._meta['openrelay/revision'];
  const stale = { ...f.context(), requestKey: 'disconnect', expected: before };
  await f.events.unsubscribe(stale, unsubscribe());
  const next = await f.events.subscribe({ ...f.context(), requestKey: 'second' }, input());
  assert.notEqual(next._meta['openrelay/revision'], before);
  await assert.rejects(
    f.events.unsubscribe(stale, unsubscribe()),
    error(-32000, 'version_conflict'),
  );
  await assert.rejects(
    f.events.unsubscribe({ ...stale, expected: null }, unsubscribe()),
    error(-32000, 'operation_applied'),
  );
  await assert.rejects(
    f.events.subscribe({ ...stale, requestKey: 'rotation' }, input(callback, replacement)),
    error(-32000, 'version_conflict'),
  );
  assert.equal(
    f.db.prepare('SELECT revision FROM mcp_event_subscriptions').get().revision,
    next._meta['openrelay/revision'],
  );
});

test('MCP wake stall follows outstanding work across fresh HTTP acceptances', async (t) => {
  const f = await fixture(t);
  await f.events.subscribe(f.context(), input());
  for (let i = 0; i < 9; i++) {
    await f.send();
    f.advance(60000);
    await f.events.runOnce();
  }
  const status = await f.events.status('a');
  assert.equal(status.pending_count, 9);
  assert.equal(status.subscriptions[0].state, 'accepted');
  assert.equal(status.subscriptions[0].stalled, true);
  await f.ack();
  assert.equal((await f.events.status('a')).subscriptions[0].stalled, false);
});

test('an accepted webhook expiring with pending work reports once, even with no new events', async (t) => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const sub = await f.events.subscribe(f.context(), input(callback, secret, { ttlMs: 180000 }));
  await f.send();
  f.advance(60000);
  await f.events.runOnce();
  assert.equal((await f.events.status('a')).subscriptions[0].state, 'accepted');
  f.advance(Date.parse(sub.refreshBefore) - f.clock() + 1);
  await f.events.runOnce();
  f.advance(60000);
  await f.events.runOnce();
  const stopped = warnings.mock.calls
    .map((call) => JSON.parse(call.arguments[0]))
    .filter((w) => w.code === 'wake_delivery_stopped');
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].reason, 'expired');
  assert.equal(stopped[0].principal_id, 'a');
});

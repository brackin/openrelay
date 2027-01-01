import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { expectStatusFor, jsonRequest } from '../../helpers/http.mjs';
import { copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { hash, worker } from '../../helpers/worker.mjs';
import { migrate, openDatabase, tx } from '../../../server/sqlite.mjs';
import { CLAUDE_FIRE_TEXT, NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';

const target = {
  provider: 'grokbot',
  url: 'https://api2.cursor.sh/automations/webhook/fixture-routine',
  token: 'fixture-secret-never-exported',
};
const claude = {
  provider: 'claude',
  url: 'https://api.anthropic.com/v1/claude_code/routines/trig_01FIXTURE/fire',
  token: 'sk-ant-oat01-fixture-secret-never-exported',
};

async function fixture(t, { path = ':memory:', fetcher } = {}) {
  const db = openDatabase(path);
  migrate(db, 'migrations');
  let stamp = Date.now() + 10000;
  const calls = [];
  const wake = new NativeWakeDispatcher(db, {
    clock: () => stamp,
    fetcher:
      fetcher ??
      (async (url, options) => {
        calls.push({ url, options });
        return new Response('', { status: 200 });
      }),
  });
  t.after(async () => {
    await wake.close();
    db.close();
  });
  db.prepare(
    "INSERT INTO principals(id,name,kind) VALUES('owner','Owner','owner'),('a','Grok Bot','agent'),('b','Muse','agent')",
  ).run();
  for (const id of ['owner', 'a', 'b'])
    db.prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES(?,?,?,'existing paired key','access')",
    ).run('tok-' + id, id, hash('key-' + id));
  db.prepare(
    "INSERT INTO threads(id,title,created_by,kind) VALUES('discussion','Fixture','owner','group')",
  ).run();
  db.prepare(
    "INSERT INTO thread_members(thread_id,principal_id) VALUES('discussion','owner'),('discussion','a'),('discussion','b')",
  ).run();
  const send = async ({
    recipient = 'a',
    wakeRequested = 1,
    content = 'Private fixture context',
    rollback = false,
  } = {}) => {
    const id = 'msg_' + randomUUID().replaceAll('-', '');
    tx(db, () => {
      db.prepare(
        "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES(?,'discussion','owner','text',?,?,?)",
      ).run(id, JSON.stringify(content), id, id);
      db.prepare(
        'INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT ?,seq,? FROM messages WHERE id=?',
      ).run(recipient, wakeRequested, id);
      if (rollback)
        db.prepare(
          "INSERT INTO principals(id,name,kind) VALUES('owner','Collision','owner')",
        ).run();
    });
    return db.prepare('SELECT seq FROM messages WHERE id=?').get(id).seq;
  };
  const row = () =>
    db.prepare("SELECT * FROM native_wake_queue WHERE principal_id='a'").get() ?? null;
  const advance = (ms) => {
    stamp += ms;
  };
  const due = () => {
    const q = row();
    if (q?.next_attempt_at) stamp = Math.max(stamp, q.next_attempt_at + 1);
  };
  const runDue = () => {
    due();
    return wake.runOnce();
  };
  const env = {
    DB: db,
    SETUP_SECRET: 'fixture-setup-secret-32characters',
    NATIVE_WAKE: wake,
    ASSETS: { fetch: () => new Response('', { status: 404 }) },
  };
  const api = (path, { key = 'key-owner', ...options } = {}) =>
    jsonRequest(worker, env, 'https://fixture.example/api/v1' + path, { key, ...options });
  const expectApi = expectStatusFor(api);
  return {
    db,
    wake,
    calls,
    send,
    row,
    advance,
    due,
    runDue,
    api,
    expectApi,
    env,
    clock: () => stamp,
  };
}

test('a stale disconnect or manual retry cannot mutate a replacement wake target', async (t) => {
  const f = await fixture(t);
  const path = '/agents/a/native-wake';
  const first = await f.api(path, { method: 'PUT', body: target, headers: { 'If-Match': '0' } });
  assert.equal(first.status, 200);
  assert.ok(first.data.revision);
  const headers = { 'If-Match': first.data.revision };
  const replacement = await f.api(path, { method: 'PUT', body: claude, headers });
  assert.equal(replacement.status, 200);
  assert.notEqual(first.data.revision, replacement.data.revision);
  await f.send();
  const before = f.row();
  assert.equal((await f.api(path + '/retry', { method: 'POST', headers })).status, 409);
  assert.equal((await f.api(path, { method: 'DELETE', headers })).status, 409);
  assert.deepEqual(f.row(), before);
  assert.equal((await f.api(path)).data.revision, replacement.data.revision);
});

test('wake intents commit atomically; quiet Team updates and unconfigured agents never cause outbound calls', async (t) => {
  const f = await fixture(t);
  await f.send({ wakeRequested: 0 });
  assert.equal(f.row(), null);
  await assert.rejects(f.send({ rollback: true }));
  assert.equal(f.row(), null);
  const first = await f.send();
  const second = await f.send();
  assert.equal(f.row().target_seq, second);
  assert.equal(f.row().state, 'waiting_for_connection');
  assert.ok(second > first);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 0);
  const status = await f.wake.status('a');
  assert.equal(status.configured, false);
  assert.equal(status.automatic_wake, false);
  assert.equal(status.pending_wake_count, 2);
  assert.deepEqual(status.available_providers, ['grokbot', 'claude', 'webhook']);
});

test('coalesced accepted wake leaves messages pending and respects cooldown for a new batch', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  await f.send();
  const seq = await f.send();
  await f.runDue();
  assert.equal(f.calls.length, 1);
  assert.equal(f.row().accepted_seq, seq);
  assert.equal(f.row().state, 'accepted');
  const request = f.calls[0].options;
  assert.equal(request.redirect, 'manual');
  assert.equal(request.headers.Authorization, 'Bearer ' + target.token);
  const payload = JSON.parse(request.body);
  assert.deepEqual(Object.keys(payload).sort(), [
    'coordination_version',
    'event_id',
    'latest_seq',
    'pending_count',
    'principal_id',
    'type',
  ]);
  // What the receiver can decide on without a call: two messages wait, the newest is seq.
  assert.equal(payload.pending_count, 2);
  assert.equal(payload.latest_seq, seq);
  assert.ok(Number.isSafeInteger(payload.coordination_version));
  assert.equal(payload.event_id, request.headers['Idempotency-Key']);
  assert.ok(!request.body.includes('Private fixture context'));
  assert.equal(
    (await f.wake.status('a')).pending_wake_count,
    2,
    'provider acceptance cannot ACK deliveries',
  );
  await f.send();
  await f.wake.runOnce();
  assert.equal(f.calls.length, 1);
  await f.runDue();
  assert.equal(f.calls.length, 1, 'acceptance is not completion');
  f.db
    .prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a' AND message_seq<=?")
    .run(seq);
  await f.runDue();
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(f.calls[1].options.body).pending_count, 1);
  assert.notEqual(JSON.parse(f.calls[1].options.body).event_id, payload.event_id);
  const visible = JSON.stringify(await f.wake.status('a'));
  assert.ok(!visible.includes(target.token));
  assert.ok(!visible.includes(target.url));
});

test('retries preserve event identity and backoff while newer messages wait for a subsequent batch', async (t) => {
  const requests = [];
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      requests.push(options);
      return new Response('', { status: requests.length === 1 ? 503 : 200 });
    },
  });
  await f.wake.configure('a', target);
  const first = await f.send();
  await f.runDue();
  const waiting = f.row();
  assert.equal(waiting.state, 'retrying');
  const second = await f.send();
  assert.equal(f.row().next_attempt_at, waiting.next_attempt_at);
  assert.equal(f.row().batch_seq, first);
  await f.runDue();
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
  assert.equal(f.row().accepted_seq, first);
  assert.equal(f.row().target_seq, second);
  assert.equal(f.row().state, 'queued');
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(first);
  await f.runDue();
  assert.equal(requests.length, 3);
  assert.equal(f.row().accepted_seq, second);
});

test('first rate-limit rejection allows a narrower wake after a partial ACK', async (t) => {
  const requests = [];
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return new Response(null, { status: 429 });
    },
  });
  await f.wake.configure('a', target);
  const first = await f.send(),
    handled = await f.send();
  await f.runDue();
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(handled);
  await f.runDue();
  assert.equal(requests[1].pending_count, 1);
  assert.equal(requests[1].latest_seq, first);
  assert.notEqual(requests[0].event_id, requests[1].event_id);
  assert.equal(f.row().attempts, 2);
  assert.equal(f.row().window_attempts, 2);
});

test('redirects are terminal, repeated provider failures are bounded, and hourly limits persist', async (t) => {
  let mode = 503,
    requests = 0;
  const f = await fixture(t, {
    fetcher: async () => {
      requests++;
      return new Response('', { status: mode, headers: { Location: 'https://evil.example' } });
    },
  });
  await f.wake.configure('a', target);
  await f.send();
  for (let i = 0; i < 5; i++) await f.runDue();
  assert.equal(requests, 5);
  assert.equal(f.row().state, 'failed');
  f.advance(10000000);
  await f.wake.runOnce();
  assert.equal(requests, 5);
  mode = 302;
  await f.send();
  await f.runDue();
  assert.equal(requests, 6);
  assert.equal(f.row().state, 'failed');
  mode = 200;
  await f.send();
  f.db
    .prepare(
      "UPDATE native_wake_queue SET window_start=?,window_attempts=120 WHERE principal_id='a'",
    )
    .run(f.clock());
  await f.runDue();
  assert.equal(requests, 6);
  assert.equal(f.row().state, 'rate_limited');
  await f.runDue();
  assert.equal(requests, 7);
  assert.equal(f.row().state, 'accepted');
});

test('mail that arrives during a refused wake gets its own attempt', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    fetcher: async () => {
      calls++;
      if (calls === 1) newer = await f.send();
      return new Response('', { status: calls === 1 ? 400 : 200 });
    },
  });
  let newer;
  await f.wake.configure('a', target);
  await f.send();
  await f.runDue();
  assert.equal(f.row().state, 'queued');
  await f.runDue();
  assert.equal(calls, 2);
  assert.equal(f.row().state, 'accepted');
  assert.equal(f.row().accepted_seq, newer);
});

test('acknowledged pending mail is skipped and disabling permanently disconnects native wake', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  await f.send();
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a'").run();
  await f.runDue();
  assert.equal(f.calls.length, 0);
  assert.equal(f.row().state, 'idle');
  await f.send();
  f.db.prepare("UPDATE principals SET active=0 WHERE id='a'").run();
  assert.equal((await f.wake.status('a')).state, 'disabled');
  assert.equal(
    f.db.prepare("SELECT 1 FROM native_wake_targets WHERE principal_id='a'").get() ?? null,
    null,
  );
  f.db.prepare("UPDATE principals SET active=1 WHERE id='a'").run();
  await f.wake.runOnce();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.wake.status('a')).state, 'waiting_for_connection');
});

test('a slow callback holds one slot and shutdown drains every started wake', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const pending = new Map(),
    started = [];
  const f = await fixture(t, {
    fetcher: async (_url, { body, signal }) => {
      const { principal_id: id } = JSON.parse(body);
      started.push(id);
      return new Promise((resolve) => {
        pending.set(id, {
          signal,
          finish: () => {
            pending.delete(id);
            resolve(new Response(null, { status: 200 }));
          },
        });
      });
    },
  });
  async function poll() {
    f.advance(2000);
    t.mock.timers.tick(2000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  try {
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      if (id > 'b')
        f.db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").run(id, id);
      await f.wake.configure(id, target);
    }
    await f.send();
    f.wake.start();
    await poll();
    assert.deepEqual(started, ['a']);
    for (const recipient of ['b', 'c', 'd', 'e']) await f.send({ recipient });
    await poll();
    assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'three slots are available for other agents');
    assert.equal(pending.size, 4);
    pending.get('b').finish();
    await new Promise((resolve) => setImmediate(resolve));
    await poll();
    assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e']);
    assert.equal(pending.size, 4);

    let closed = false;
    const closing = f.wake.close().then(() => {
      closed = true;
    });
    for (const { signal } of pending.values()) assert.equal(signal.aborted, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    for (const { finish } of pending.values()) finish();
    await closing;
    assert.equal(closed, true);
  } finally {
    for (const { finish } of pending.values()) finish();
  }
});

test('lease claims prevent concurrent dispatch and a configuration removal cannot be overwritten by an in-flight result', async (t) => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const f = await fixture(t, {
    fetcher: async () => {
      started.resolve();
      return response.promise;
    },
  });
  const second = new NativeWakeDispatcher(f.db, {
    clock: f.clock,
    fetcher: async () => {
      throw Error('duplicate dispatch');
    },
  });
  t.after(() => second.close());
  await f.wake.configure('a', target);
  await f.send();
  f.due();
  const active = f.wake.runOnce();
  await started.promise;
  await second.runOnce();
  assert.equal(f.row().attempts, 1);
  await f.wake.configure('a', null);
  response.resolve(new Response('', { status: 200 }));
  await active;
  assert.equal(f.row().state, 'waiting_for_connection');
  assert.equal(f.row().last_accepted_at, null);
});

test('persisted queue and expired in-flight lease recover after restart with the same event key', async (t) => {
  const directory = await tempDirectory(t, 'apc-native-wake-');
  const f = await fixture(t, { path: join(directory, 'queue.sqlite') });
  await f.wake.configure('a', target);
  const seq = await f.send();
  f.db
    .prepare(
      "UPDATE native_wake_queue SET state='sending',batch_seq=?,event_id='stable-restart-event',attempts=1,lease_id='dead-process',lease_until=?,next_attempt_at=? WHERE principal_id='a'",
    )
    .run(seq, f.clock() + 30000, f.clock() + 30000);
  const reopened = openDatabase(join(directory, 'queue.sqlite'));
  const calls = [];
  const restarted = new NativeWakeDispatcher(reopened, {
    clock: f.clock,
    fetcher: async (_url, options) => {
      calls.push(options);
      return new Response('', { status: 200 });
    },
  });
  t.after(async () => {
    await restarted.close();
    reopened.close();
  });
  await restarted.runOnce();
  assert.equal(calls.length, 0);
  f.advance(31000);
  await restarted.runOnce();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['Idempotency-Key'], 'stable-restart-event');
  assert.equal(f.row().state, 'accepted');
});

test('native settings preserve other connections and coalesce repeated retries', async (t) => {
  const f = await fixture(t),
    path = '/agents/a/native-wake';
  const sibling = {
    ...target,
    url: 'https://api2.cursor.sh/automations/webhook/other-agent',
    token: 'other-fixture-secret',
  };
  await f.wake.configure('b', sibling);
  const siblingBefore =
    f.db.prepare("SELECT * FROM native_wake_targets WHERE principal_id='b'").get() ?? null;
  const events = {
    supported: true,
    configured: true,
    active_subscriptions: 1,
    subscriptions: [{ id: 'existing_callback' }],
    automatic_wake: true,
    pending_count: 1,
  };
  f.env.MCP_EVENTS = { status: async () => structuredClone(events) };
  const seq = await f.send();
  const saved = await f.api(path, { method: 'PUT', body: target });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.supported, true);
  assert.equal(saved.data.configured, true);
  assert.equal(saved.data.state, 'queued');
  assert.equal(f.calls.length, 0, 'saving delegates to the queue and does not dispatch inline');
  assert.equal((await f.api('/agents/a/native-wake')).data.configured, true);
  const own = await f.api('/receiver/wake', { key: 'key-a' });
  assert.equal(own.data.configured, true);
  assert.equal(own.data.setup_url, 'https://fixture.example/#wake-agent=a');
  await f.expectApi(403, '/receiver/wake', { key: 'key-owner' });
  await f.expectApi(405, '/receiver/wake', { key: 'key-a', method: 'PUT', body: target });
  const status = await f.api('/agents/receiving');
  const current = status.data.items.find((item) => item.id === 'a');
  assert.equal(current.native_wake.configured, true);
  assert.equal(current.wake_webhook.state, 'queued');
  assert.deepEqual(current.event_wake, events);
  const retry = () => f.api(path + '/retry', { method: 'POST', body: {} });
  const firstRetry = await retry(),
    batch = f.row();
  assert.equal(firstRetry.status, 200);
  assert.equal(firstRetry.data.state, 'queued');
  assert.equal((await retry()).data.state, 'queued');
  assert.equal(f.row().event_id, batch.event_id);
  await f.runDue();
  assert.equal(f.calls.length, 1);
  const accepted = await f.api(path);
  assert.equal(accepted.data.state, 'accepted');
  assert.equal(accepted.data.last_http_status, 200);
  for (const result of [saved, own, status, accepted]) {
    assert.ok(!JSON.stringify(result.data).includes(target.url));
    assert.ok(!JSON.stringify(result.data).includes(target.token));
  }
  const removed = await f.api(path, { method: 'DELETE' });
  assert.equal(removed.data.configured, false);
  assert.equal((await f.api('/receiver/wake', { key: 'key-a' })).data.wake_webhook, null);
  assert.equal((await f.api('/agents/a/native-wake')).data.configured, false);
  assert.deepEqual(
    f.db.prepare("SELECT * FROM native_wake_targets WHERE principal_id='b'").get() ?? null,
    siblingBefore,
  );
  assert.deepEqual(
    (await f.api('/agents/receiving')).data.items.find((item) => item.id === 'a').event_wake,
    events,
  );
  assert.equal(
    f.db
      .prepare("SELECT acked_at FROM deliveries WHERE message_seq=? AND recipient_id='a'")
      .get(seq).acked_at,
    null,
  );
  assert.equal((await f.api('/me', { key: 'key-a' })).data.principal.id, 'a');
  f.advance(60000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 1);
});

test('native webhook writes retain owner, origin and target validation and failed observations stay unknown', async (t) => {
  const f = await fixture(t),
    path = '/agents/a/native-wake';
  const readTarget = () =>
    f.db.prepare("SELECT * FROM native_wake_targets WHERE principal_id='a'").get();
  const cookie = 'ag_session=fixture-session';
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind,parent_id) VALUES('session','owner',?,'Browser','session','tok-owner')",
    )
    .run(hash('fixture-session'));
  const browser = (origin) => ({ key: null, headers: { Cookie: cookie, Origin: origin } });
  const foreign = browser('https://evil.example');
  await f.expectApi(403, path, { ...foreign, method: 'PUT', body: target });
  const configured = await f.api(path, {
    ...browser('https://fixture.example'),
    method: 'PUT',
    body: target,
  });
  assert.equal(configured.status, 200);
  assert.equal(configured.data.configured, true);
  assert.ok(!JSON.stringify(configured.data).includes(target.token));
  assert.ok(!JSON.stringify(configured.data).includes(target.url));
  const saved = readTarget();
  const status = await f.api('/agents/receiving');
  assert.equal(status.status, 200);
  const inactive = status.data.items.find((item) => item.id === 'b').native_wake;
  assert.equal(inactive.configured, false);
  assert.equal(inactive.provider, null);

  await f.expectApi(403, path, { ...foreign, method: 'DELETE' });
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const body = method === 'PUT' ? target : undefined;
    await f.expectApi(403, path, { key: 'key-a', method, body });
    await f.expectApi(401, path, { key: null, method, body });
  }
  for (const body of [
    { ...target, url: 'https://evil.example/private-target' },
    { ...target, url: target.url + '?secret=yes' },
    { ...target, token: '' },
    { ...target, provider: 'muse' },
  ])
    await f.expectApi(400, path, { method: 'PUT', body });
  assert.deepEqual(readTarget(), saved);

  const failure = async () => {
    throw new Error('private-provider-error-must-not-leak');
  };
  f.env.NATIVE_WAKE = { status: failure };
  f.env.MCP_EVENTS = { status: failure };
  const receiving = await f.api('/agents/receiving');
  assert.equal(receiving.status, 200);
  for (const item of receiving.data.items) {
    assert.deepEqual(item.native_wake, { supported: true, load_error: true, state: 'unavailable' });
    assert.deepEqual(item.event_wake, { supported: true, load_error: true, state: 'unavailable' });
    assert.equal(item.wake_webhook.state, 'unknown');
  }
  assert.ok(!JSON.stringify(receiving.data).includes('private-provider-error'));
  assert.equal(
    (await f.api(path)).status,
    503,
    'direct status failures must not look like missing configuration',
  );
  assert.deepEqual(readTarget(), saved);
});

test('replacing a destination retries its pending mail without inheriting acceptance from the previous destination', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  const seq = await f.send();
  await f.runDue();
  assert.equal(f.row().accepted_seq, seq);
  assert.equal(f.calls.length, 1);
  const replacement = {
    ...target,
    url: 'https://api2.cursor.sh/automations/webhook/replacement-routine',
    token: 'replacement-secret',
  };
  await f.wake.configure('a', replacement);
  assert.equal(f.row().accepted_seq, 0);
  assert.equal(f.row().last_accepted_at, null);
  f.advance(31000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, replacement.url);
  assert.equal(f.calls[1].options.headers.Authorization, 'Bearer ' + replacement.token);
  assert.equal(f.row().accepted_seq, seq);
  assert.equal((await f.wake.status('a')).pending_wake_count, 1);
});

test('accepted work becomes stalled without repeated model wakes, and explicit retry preserves quotas', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  await f.send();
  await f.runDue();
  const firstId = JSON.parse(f.calls[0].options.body).event_id;
  let status = await f.wake.status('a');
  assert.equal(status.stalled, false);
  assert.equal(status.manual_retry_available, true);
  assert.equal(status.cooldown_seconds, 2);
  assert.equal(status.max_attempts_per_hour, 120);
  f.advance(5 * 60000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 1, 'accepted requests are not automatically resubmitted');
  status = await f.wake.status('a');
  assert.equal(status.stalled, true);
  assert.equal(status.state, 'accepted');
  const before = f.row();
  await f.wake.retry('a');
  const queued = f.row();
  assert.equal(queued.window_attempts, before.window_attempts);
  assert.equal(queued.window_start, before.window_start);
  assert.equal(queued.cooldown_until, before.cooldown_until);
  assert.equal(queued.state, 'queued');
  assert.equal(queued.accepted_seq, 0);
  assert.notEqual(queued.event_id, firstId);
  await f.wake.retry('a');
  assert.equal(
    f.row().event_id,
    queued.event_id,
    'repeated retry clicks cannot replace an active batch',
  );
  await f.runDue();
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(f.calls[1].options.body).event_id, queued.event_id);
  assert.equal((await f.wake.status('a')).pending_wake_count, 1);
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a'").run();
  status = await f.wake.status('a');
  assert.equal(status.state, 'idle');
  assert.equal(status.stalled, false);
  assert.equal(status.manual_retry_available, false);
  await f.wake.retry('a');
  f.advance(60000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 2, 'empty inbox does not trigger a manual check');
});

test('explicit retry skips ACKed mail before dispatch and cannot reset an exhausted hourly budget', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  await f.send();
  await f.runDue();
  await f.wake.retry('a');
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a'").run();
  await f.runDue();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.wake.status('a')).state, 'idle');
  await f.send();
  await f.runDue();
  assert.equal(f.calls.length, 2);
  f.db
    .prepare(
      "UPDATE native_wake_queue SET window_start=?,window_attempts=120 WHERE principal_id='a'",
    )
    .run(f.clock());
  await f.wake.retry('a');
  await f.runDue();
  assert.equal(f.calls.length, 2);
  assert.equal(f.row().state, 'rate_limited');
  const limited = f.row();
  await f.wake.retry('a');
  assert.equal(f.row().next_attempt_at, limited.next_attempt_at);
  assert.equal(f.row().window_attempts, 120);
  await f.wake.configure('a', null);
  await f.wake.retry('a');
  f.advance(10000000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 2);
});

test('manual retry does not invalidate an active lease or change its uncertain retry identity', async (t) => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const attempts = [];
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      attempts.push(options);
      if (attempts.length === 1) {
        started.resolve();
        return response.promise;
      }
      return new Response('', { status: 200 });
    },
  });
  await f.wake.configure('a', target);
  await f.send();
  f.due();
  const pending = f.wake.runOnce();
  await started.promise;
  const active = f.row();
  await f.wake.retry('a');
  assert.equal(f.row().lease_id, active.lease_id);
  assert.equal(f.row().event_id, active.event_id);
  response.resolve(new Response('', { status: 503 }));
  await pending;
  await f.wake.retry('a');
  assert.equal(f.row().event_id, active.event_id);
  await f.runDue();
  assert.equal(attempts[0].headers['Idempotency-Key'], attempts[1].headers['Idempotency-Key']);
});

test('a provider wait survives native disconnect and restart, scoped to the original URL', async (t) => {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    return calls.length === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
      : new Response(null, { status: 200 });
  };
  const f = await fixture(t, { fetcher });
  await f.wake.configure('a', target);
  await f.send();
  await f.runDue();
  const deadline = f.clock() + 90000;
  assert.equal(f.row().retry_after, deadline);
  await f.wake.configure('a', null);
  assert.equal(f.db.prepare('SELECT * FROM native_wake_targets').get(), undefined);
  const saved = f.db.prepare('SELECT * FROM wake_retry_deadlines').get();
  assert.match(saved.destination, /^native_[a-f0-9]{64}$/);
  assert.equal(saved.retry_after, deadline);
  await f.wake.close();

  const restarted = new NativeWakeDispatcher(f.db, { clock: f.clock, fetcher });
  try {
    f.advance(61000);
    const other = { ...target, url: target.url + '-other' };
    await restarted.configure('a', other);
    await restarted.runOnce();
    assert.deepEqual(calls, [target.url, other.url]);
    await restarted.configure('a', { ...target, token: 'new-fixture-key' });
    assert.equal(f.row().next_attempt_at, deadline);
    f.advance(28999);
    await restarted.runOnce();
    assert.equal(calls.length, 2);
    f.advance(1);
    await restarted.runOnce();
    assert.deepEqual(calls, [target.url, other.url, target.url]);
    await restarted.configure('a', other);
    assert.equal(f.db.prepare('SELECT * FROM wake_retry_deadlines').get(), undefined);
  } finally {
    await restarted.close();
  }
});

test('a final Retry-After follows its callback while the local cooldown follows the agent', async (t) => {
  const calls = [];
  const f = await fixture(t, {
    fetcher: async (url) => {
      calls.push(url);
      return calls.length === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
        : new Response(null, { status: 200 });
    },
  });
  await f.wake.configure('a', target);
  await f.send();
  f.db.exec("UPDATE native_wake_queue SET attempts=4 WHERE principal_id='a'");
  await f.runDue();
  const deadline = f.clock() + 90000;
  assert.equal(f.row().state, 'failed');
  await f.wake.retry('a');
  assert.equal(f.row().next_attempt_at, deadline);
  const other = { ...target, url: target.url + '-replacement' };
  await f.wake.configure('a', other);
  await f.wake.runOnce();
  assert.deepEqual(calls, [target.url]);
  f.advance(2000);
  await f.wake.runOnce();
  assert.deepEqual(calls, [target.url, other.url]);
  await f.wake.configure('a', target);
  assert.equal(f.row().next_attempt_at, deadline);
});

test('disabling an agent removes its credentials but preserves the provider wait on reconnect', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    fetcher: async () =>
      ++calls === 1
        ? new Response(null, { status: 503, headers: { 'Retry-After': '90' } })
        : new Response(null, { status: 200 }),
  });
  await f.wake.configure('a', target);
  await f.send();
  await f.runDue();
  const deadline = f.clock() + 90000;
  f.db.exec(
    "UPDATE principals SET active=0 WHERE id='a'; UPDATE principals SET active=1 WHERE id='a'",
  );
  assert.equal((await f.wake.status('a')).configured, false);
  f.advance(61000);
  await f.wake.configure('a', { ...target, token: 'new-fixture-key' });
  assert.equal(f.row().next_attempt_at, deadline);
  await f.wake.runOnce();
  assert.equal(calls, 1);
  f.advance(29000);
  await f.wake.runOnce();
  assert.equal(calls, 2);
});

test('upgrading an existing native queue keeps its wait across disconnect without keeping credentials', async (t) => {
  const directory = await tempDirectory(t, 'openrelay-wake-upgrade-');
  for (const file of await readdir('migrations'))
    if (file.endsWith('.sql') && file < '0079')
      await copyFile(join('migrations', file), join(directory, file));
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db, directory);
  const stamp = Date.now(),
    deadline = stamp + 90000;
  db.exec("INSERT INTO principals(id,name,kind) VALUES('a','Desk','agent'),('b','Other','agent')");
  db.prepare("INSERT INTO native_wake_targets VALUES('a','grokbot',?,?,'revision-1',?)").run(
    target.url,
    target.token,
    new Date(stamp).toISOString(),
  );
  db.prepare(`INSERT INTO native_wake_queue(principal_id,state,next_attempt_at,retry_after,updated_at)
    VALUES('a','retrying',?,?,?)`).run(deadline, deadline, new Date(stamp).toISOString());
  migrate(db, 'migrations');
  const wake = new NativeWakeDispatcher(db, { clock: () => stamp });
  try {
    await wake.configure('a', null);
    assert.equal(db.prepare('SELECT * FROM native_wake_targets').get(), undefined);
    await wake.configure('b', target);
    await wake.configure('a', { ...target, token: 'replacement' });
    const waits = db
      .prepare('SELECT principal_id,retry_after FROM native_wake_queue ORDER BY principal_id')
      .all();
    assert.deepEqual(
      waits.map((row) => [row.principal_id, row.retry_after]),
      [
        ['a', deadline],
        ['b', 0],
      ],
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    await wake.close();
  }
});

test('Grok accepts only HTTP 200 and honors Retry-After on transient failure', async (t) => {
  let status = 429;
  const f = await fixture(t, {
    fetcher: async () => new Response('', { status, headers: { 'Retry-After': '120' } }),
  });
  await f.wake.configure('a', target);
  await f.send();
  f.due();
  const first = f.clock();
  await f.wake.runOnce();
  assert.equal(f.row().state, 'retrying');
  assert.ok(f.row().next_attempt_at >= first + 120000);
  status = 202;
  await f.runDue();
  assert.equal(f.row().state, 'failed');
  assert.equal((await f.wake.status('a')).automatic_wake, false);
  assert.equal((await f.wake.status('a')).pending_wake_count, 1);
});

test('an ACKed uncertain batch is retired before newer mail receives its own wake', async (t) => {
  const requests = [];
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      requests.push(options);
      return new Response('', { status: requests.length === 1 ? 503 : 200 });
    },
  });
  await f.wake.configure('a', target);
  const oldSeq = await f.send();
  await f.runDue();
  const oldId = requests[0].headers['Idempotency-Key'];
  const newSeq = await f.send();
  f.db
    .prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a' AND message_seq=?")
    .run(oldSeq);
  await f.runDue();
  assert.equal(requests.length, 1, 'No retry may wake an agent for a batch it already handled');
  assert.equal(f.row().state, 'queued');
  assert.equal(f.row().event_id, null);
  assert.equal(f.row().window_attempts, 1, 'Skipping handled mail preserves the transport quota');
  await f.runDue();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[1].headers['Idempotency-Key'], oldId);
  assert.equal(f.row().accepted_seq, newSeq);
  assert.equal((await f.wake.status('a')).pending_wake_count, 1);
});

test('shutdown does not start queued callbacks after its abort pass has completed', async (t) => {
  const f = await fixture(t);
  await f.wake.configure('a', target);
  await f.send();
  f.due();
  const running = f.wake.runOnce();
  await f.wake.close();
  await running;
  assert.equal(f.calls.length, 0);
  assert.equal(f.row().state, 'queued', 'Unstarted work stays available for the next process');
  assert.equal(f.row().attempts, 0);
});

test('a Claude routine fire carries fixed text, waits three minutes between attempts and stops at 20 an hour', async (t) => {
  let status = 200;
  const calls = [];
  const f = await fixture(t, {
    fetcher: async (url, options) => {
      calls.push({ url, options });
      return new Response('', { status, headers: { 'Retry-After': '1' } });
    },
  });
  await f.wake.configure('a', claude);
  const configured = await f.wake.status('a');
  assert.equal(configured.provider, 'claude');
  assert.equal(configured.cooldown_seconds, 180);
  assert.equal(configured.max_attempts_per_hour, 20);
  await f.send();
  await f.send();
  f.due();
  const first = f.clock();
  await f.wake.runOnce();
  assert.equal(calls.length, 1, 'a burst becomes one fire');
  assert.equal(calls[0].url, claude.url);
  const request = calls[0].options;
  assert.equal(request.redirect, 'manual');
  assert.equal(request.headers.Authorization, 'Bearer ' + claude.token);
  assert.equal(request.headers['anthropic-version'], '2023-06-01');
  assert.equal(request.headers['Idempotency-Key'], undefined);
  assert.deepEqual(JSON.parse(request.body), { text: CLAUDE_FIRE_TEXT });
  assert.ok(!request.body.includes('Private fixture context'));
  assert.equal(f.row().state, 'accepted');
  assert.equal((await f.wake.status('a')).pending_wake_count, 2, 'a fire never ACKs mail');

  await f.send();
  f.advance(60000);
  await f.wake.runOnce();
  assert.equal(calls.length, 1, 'new mail during a run waits for the gap');
  assert.ok(f.row().next_attempt_at >= first + 180000);
  f.due();
  const second = f.clock();
  status = 503;
  await f.wake.runOnce();
  assert.equal(calls.length, 2);
  assert.ok(second - first >= 180000);
  assert.equal(f.row().state, 'retrying');
  assert.ok(
    f.row().next_attempt_at >= second + 180000,
    'a retry may start a second run, so it waits as long',
  );

  status = 200;
  f.db
    .prepare(
      "UPDATE native_wake_queue SET window_start=?,window_attempts=20 WHERE principal_id='a'",
    )
    .run(f.clock());
  await f.runDue();
  assert.equal(calls.length, 2);
  assert.equal(f.row().state, 'rate_limited');

  const visible = JSON.stringify(await f.wake.status('a'));
  assert.ok(!visible.includes(claude.token));
  assert.ok(!visible.includes(claude.url));
});

test('owners save Claude routine targets only with their exact Fire URL and token', async (t) => {
  const f = await fixture(t);
  for (const body of [
    { ...claude, provider: 'grokbot' },
    { ...target, provider: 'claude' },
    { ...claude, url: claude.url.replace('/fire', '/other') },
    { ...claude, token: 'not-a-claude-token' },
  ]) {
    await f.expectApi(400, '/agents/a/native-wake', { method: 'PUT', body });
  }
  const saved = await f.api('/agents/a/native-wake', { method: 'PUT', body: claude });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.provider, 'claude');
  assert.ok(!JSON.stringify(saved.data).includes(claude.token));
  const receiving = await f.api('/agents/receiving');
  assert.equal(receiving.data.items.find((x) => x.id === 'a').native_wake.provider, 'claude');
  const replaced = await f.api('/agents/a/native-wake', { method: 'PUT', body: target });
  assert.equal(replaced.data.provider, 'grokbot');
});

test('a generic HTTPS webhook wake signs its body-free JSON with HMAC-SHA256 without leaking the secret', async (t) => {
  const f = await fixture(t);
  const { calls } = f;
  const generic = {
    provider: 'webhook',
    url: 'https://bot.example.com/hooks/openrelay',
    token: 'whsec_test_signing_secret_0123456789',
  };
  const saved = await f.api('/agents/a/native-wake', { method: 'PUT', body: generic });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.provider, 'webhook');
  assert.ok(!JSON.stringify(saved.data).includes(generic.token));
  await f.send();
  await f.runDue();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, generic.url);
  const { headers, body, redirect } = calls[0].options;
  assert.equal(redirect, 'manual');
  assert.equal(headers.Authorization, undefined, 'HMAC webhook must not send raw secret in Bearer');
  const ts = headers['X-OpenRelay-Timestamp'];
  assert.match(ts, /^\d+$/);
  const expectedSig =
    'sha256=' + createHmac('sha256', generic.token).update(`${ts}.${body}`).digest('hex');
  assert.equal(headers['X-OpenRelay-Signature'], expectedSig);
  const payload = JSON.parse(body);
  assert.equal(payload.type, 'openrelay.mailbox_changed');
  assert.equal(payload.principal_id, 'a');
  assert.equal(payload.pending_count, 1);
  assert.ok(!body.includes('Private fixture context'));
});

test('migration 0039 keeps saved Grok Bot connections and their wake triggers', async (t) => {
  const directory = await tempDirectory(t, 'openrelay-wake-schema-');
  for (const file of await readdir('migrations'))
    if (file.endsWith('.sql') && file < '0039')
      await copyFile(join('migrations', file), join(directory, file));
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db, directory);
  db.prepare(
    "INSERT INTO principals(id,name,kind) VALUES('owner','Owner','owner'),('a','Grok Bot','agent')",
  ).run();
  db.prepare(
    "INSERT INTO native_wake_targets VALUES('a','grokbot',?,?,'revision-1','2026-12-01T00:00:00.000Z')",
  ).run(target.url, target.token);
  const before = db.prepare('SELECT * FROM native_wake_targets').all();
  migrate(db, 'migrations');
  assert.deepEqual(db.prepare('SELECT * FROM native_wake_targets').all(), before);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.deepEqual(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'native_wake_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name),
    ['native_wake_agent_disabled', 'native_wake_delivery_insert'],
  );
  db.prepare(
    "INSERT INTO threads(id,title,created_by,kind) VALUES('discussion','Fixture','owner','group')",
  ).run();
  db.prepare(
    "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES('m1','discussion','owner','text','\"hi\"','m1','m1')",
  ).run();
  db.prepare(
    "INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT 'a',seq,1 FROM messages WHERE id='m1'",
  ).run();
  assert.equal(
    db.prepare("SELECT state FROM native_wake_queue WHERE principal_id='a'").get().state,
    'queued',
  );
  assert.throws(() =>
    db.prepare("UPDATE native_wake_targets SET provider='other' WHERE principal_id='a'").run(),
  );
  db.prepare("UPDATE native_wake_targets SET provider='claude' WHERE principal_id='a'").run();
  db.prepare("UPDATE principals SET active=0 WHERE id='a'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM native_wake_targets').get().n, 0);
});

test('a clock corrected backwards does not hold wakes until the wrong time returns', async (t) => {
  const f = await fixture(t),
    month = 30 * 86400000;
  await f.wake.configure('a', target);
  f.advance(month);
  await f.send();
  await f.runDue();
  assert.equal(f.calls.length, 1);
  f.advance(-month);
  await f.send();
  // The first poll forgets the future times; the next sends.
  await f.wake.runOnce();
  f.advance(3000);
  await f.wake.runOnce();
  assert.equal(f.calls.length, 2);
});

test('stopping the server during a wake does not use up an attempt or change its event', async (t) => {
  const events = [];
  const f = await fixture(t, {
    fetcher: (_url, { headers, signal }) =>
      new Promise((_resolve, reject) => {
        events.push(headers['Idempotency-Key']);
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  });
  await f.wake.configure('a', target);
  await f.send();
  f.due();
  f.db.prepare("UPDATE native_wake_queue SET attempts=4 WHERE principal_id='a'").run();
  const running = f.wake.runOnce();
  while (!events.length) await new Promise((resolve) => setImmediate(resolve));
  await f.wake.close();
  await running;
  const stopped = f.row();
  assert.equal(stopped.state, 'retrying');
  assert.equal(stopped.attempts, 4, 'the fifth attempt is still available');
  assert.equal(stopped.event_id, events[0]);
  assert.ok(stopped.next_attempt_at <= f.clock() + 2000, 'only the cooldown delays the retry');
});

test('repeated settings preserve an accepted batch and uncertain HTTP retries keep identical bytes', async (t) => {
  const calls = [];
  const f = await fixture(t, {
    fetcher: async (_url, options) => {
      calls.push(options);
      if (calls.length === 1) throw Error('response dropped');
      return new Response('', { status: 200 });
    },
  });
  await f.wake.configure('a', target);
  const seq = await f.send();
  await f.send();
  await f.runDue();
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE message_seq=?").run(seq);
  await f.runDue();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  await f.wake.configure('a', { ...target });
  assert.equal(f.row().state, 'accepted');
  await f.runDue();
  assert.equal(calls.length, 2);
});
test('a lost routine response requires reconciliation before another fire', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    fetcher: async () => {
      calls++;
      throw Error('lost');
    },
  });
  await f.wake.configure('a', claude);
  await f.send();
  await f.runDue();
  f.advance(600000);
  await f.wake.runOnce();
  assert.equal(calls, 1);
  assert.equal(f.row().state, 'failed');
});

test('ongoing accepted wakes do not hide old work or repeatedly alert on it', async (t) => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  await f.wake.configure('a', target);
  for (let i = 0; i < 9; i++) {
    await f.send();
    f.advance(60000);
    await f.wake.runOnce();
  }
  assert.equal(f.calls.length, 9);
  assert.equal((await f.wake.status('a')).stalled, true);
  assert.equal(
    warnings.mock.calls.filter((c) => JSON.parse(c.arguments[0]).code === 'wake_unhandled').length,
    1,
  );
  f.db.prepare("UPDATE deliveries SET acked_at='handled' WHERE recipient_id='a'").run();
  await f.send({ wakeRequested: 0 });
  assert.equal((await f.wake.status('a')).stalled, false);
});

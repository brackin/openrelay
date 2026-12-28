// Reconstruct crash boundaries with committed server claims and saved final answers.
// No process or model is running during recovery. The lease is still live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { check } from '../../../scripts/listener/check.mjs';
import { listenerContext } from '../../../scripts/listener/context.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { InterruptedMailbox } from '../../../scripts/listener/native-mailbox.mjs';
import { forwardCheck } from '../../../scripts/listener/process.mjs';
import { watchNative } from '../../../scripts/listener/native-watch.mjs';
import { watch } from '../../../scripts/listener/watch.mjs';
import { readState, writeState } from '../../../scripts/shared/private-state.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { worker } from '../../helpers/worker.mjs';

async function listener(t, isolated, handler) {
  const { root, app, url, owner, call } = await deliveryFixture(t, { autoStart: false, handler });
  const { principal, token } = await call('/agents', owner.access_key, { name: 'Writer' });
  const connection = { url, principal_id: principal.id };
  const identity = { ...connection, token: token.token };
  const profile = join(root, 'profile.json');
  const state = profile + '.automation';
  const runner = {
    mode: 'native',
    isolated_workspace: isolated,
    cwd: root,
    result_protocol: 'hermes',
    argv: ['unused'],
    timeout_seconds: 30,
  };
  const runner_file = join(state, 'runner.json');
  await writeState(profile, identity);
  await writeState(runner_file, runner);
  await writeState(join(state, 'listener.json'), { runner_file, delivery_mode: 'native' });
  const ctx = await listenerContext({
    cli: resolve('cli/openrelay.mjs'),
    env: { OPENRELAY_CONFIG: profile },
  });
  const started = [];
  const engine = {
    identity,
    runner,
    signal: t.signal,
    async run({ message }) {
      started.push(message.id);
      return 'Recovered answer';
    },
  };
  async function send(key = owner.access_key) {
    const { message } = await call(
      '/messages',
      key,
      { type: 'text', to: [principal.id], content: 'Question' },
      { send: true },
    );
    return message;
  }
  const db = app.database;
  const lease = () =>
    db.prepare('SELECT holder,fence FROM receiver_leases WHERE principal_id=?').get(principal.id);
  return {
    ctx,
    hub: app.agentEvents,
    engine,
    db,
    lease,
    started,
    send,
    connection,
    reviewer: async () =>
      (await call('/agents', owner.access_key, { name: 'Reviewer' })).token.token,
    restart: () => watchNative(ctx, engine, { stopped: t.signal }),
    drain: () => check({ ...ctx, nativeEngine: engine }),
  };
}

test('isolated recovery skips a busy chat and its queued follow-up, keeping both under the same lease', async (t) => {
  const f = await listener(t, true);
  const first = await f.send(),
    queued = await f.send(),
    other = await f.send(await f.reviewer());
  const release = Promise.withResolvers();
  const start = f.engine.run;
  f.engine.run = async (input) => {
    const answer = await start(input);
    if (input.message.id === first.id) await release.promise;
    return answer;
  };
  const drain = f.drain();
  drain.catch(() => {});
  const receipt = (id) => readState(f.ctx.at('receipts/' + id + '.json'));
  try {
    await t.waitFor(
      async () => {
        assert.ok(f.started.includes(first.id));
        assert.equal((await receipt(other.id))?.phase, 'acked');
      },
      { timeout: 10000 },
    );
    assert.ok(f.lease());
    assert.equal((await receipt(first.id)).phase, 'queued');
    assert.equal(await receipt(queued.id), null);
  } finally {
    release.resolve();
    assert.equal((await drain).acknowledged, 3);
  }
  assert.equal(f.lease(), undefined);
  assert.deepEqual(
    f.started.filter((id) => id !== other.id),
    [first.id, queued.id],
  );
});

test('isolated recovery uses a free slot on the next page without reading past it', async (t) => {
  const pages = [];
  const f = await listener(t, true, {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname !== '/api/v1/inbox') return worker.fetch(request, env, ctx);
      pages.push(url.searchParams.get('after'));
      url.searchParams.set('limit', '2');
      const response = await worker.fetch(new Request(url, request), env, ctx);
      const page = await response.json();
      page.context.principal.name = 'Page ' + pages.length;
      return Response.json(page);
    },
  });
  const first = await f.send(),
    queued = await f.send(),
    followup = await f.send();
  const reviewer = await f.reviewer();
  const other = await f.send(reviewer),
    later = await f.send(reviewer);
  const gate = Promise.withResolvers();
  const names = new Map();
  const start = f.engine.run;
  f.engine.run = async (input) => {
    names.set(input.message.id, input.recipientName);
    const answer = await start(input);
    if (input.message.id === first.id) await gate.promise;
    return answer;
  };
  const drain = f.drain();
  drain.catch(() => {});
  try {
    await t.waitFor(
      async () => {
        const receipt = await readState(f.ctx.at('receipts/' + other.id + '.json'));
        assert.equal(receipt?.phase, 'acked');
        assert.ok(f.started.includes(first.id));
      },
      { timeout: 10000 },
    );
    assert.deepEqual(pages, ['0', String(queued.seq)]);
    assert.ok(f.lease());
    assert.equal(f.started.length, 2);
  } finally {
    gate.resolve();
    assert.equal((await drain).acknowledged, 5);
  }
  assert.deepEqual(pages, ['0', String(queued.seq), String(other.seq), String(later.seq)]);
  assert.deepEqual(
    f.started.filter((id) => id !== other.id && id !== later.id),
    [first.id, queued.id, followup.id],
  );
  assert.deepEqual(
    [first, queued, followup, other, later].map((m) => names.get(m.id)),
    ['Page 1', 'Page 1', 'Page 2', 'Page 2', 'Page 3'],
  );
  assert.equal(f.lease(), undefined);
});

test('a failed isolated session leaves its follow-up unclaimed and lets the other chat finish once', async (t) => {
  const f = await listener(t, true);
  const first = await f.send(),
    queued = await f.send(),
    reviewer = await f.reviewer();
  const other = await f.send(reviewer),
    later = await f.send(reviewer);
  const start = f.engine.run;
  f.engine.run = async (input) => {
    const answer = await start(input);
    if (input.message.id === first.id) throw Error('Session setup failed');
    return answer;
  };
  for (let i = 0; i < 2; i++) await assert.rejects(f.drain(), /Session setup failed/);
  assert.deepEqual(
    f.started.filter((id) => id !== first.id),
    [other.id, later.id],
  );
  assert.equal(await readState(f.ctx.at('receipts/' + queued.id + '.json')), null);
  assert.equal(f.lease(), undefined);
  f.engine.run = start;
  assert.equal((await f.drain()).acknowledged, 2);
  assert.deepEqual(f.started.slice(-2), [first.id, queued.id]);
});

for (const commit of ['early', 'late', 'held']) {
  test(
    'a stalled isolated send frees a pickup slot only with a matching ACK, commit=' + commit,
    { timeout: 15000 },
    async (t) => {
      const f = await listener(t, true);
      const slow = await f.send(),
        reviewer = await f.reviewer(),
        fast = await f.send(reviewer);
      const stop = new AbortController();
      f.engine.signal = stop.signal;
      const host = Promise.withResolvers(),
        response = Promise.withResolvers();
      const saved = Promise.withResolvers(),
        blocked = Promise.withResolvers(),
        checked = Promise.withResolvers();
      const start = f.engine.run,
        api = f.ctx.api;
      f.engine.run = async (input) => {
        const answer = await start(input);
        if (input.message.id === slow.id) await host.promise;
        return answer;
      };
      const reads = [];
      f.ctx.api = async (target, options) => {
        if (options.headers?.['X-OpenRelay-Ack-Input'] === fast.id) {
          if (commit === 'early') {
            const result = await api(target, options);
            blocked.resolve();
            await response.promise;
            return result;
          }
          blocked.resolve();
          if (commit === 'late') {
            await checked.promise;
            const result = await api(target, options);
            saved.resolve();
            await response.promise;
            return result;
          }
          await response.promise;
        }
        const value = await api(target, options);
        if (target.path.endsWith('/receipts')) {
          reads.push(value.message_id);
          checked.resolve();
        }
        return value;
      };
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const running = watchNative(f.ctx, f.engine, { stopped: stop.signal });
      running.catch(() => {});
      try {
        await blocked.promise;
        const lease = f.lease();
        const next = await f.send(reviewer);
        t.mock.timers.tick(250);
        await checked.promise;
        await settle();
        assert.deepEqual(reads, [fast.id]);
        const receipt = f.ctx.at('receipts/' + fast.id + '.json');
        assert.equal((await readState(receipt)).phase, 'completed');
        if (commit === 'late') {
          await saved.promise;
          assert.ok(!f.started.includes(next.id));
          t.mock.timers.tick(1500);
        }
        if (commit === 'held') {
          assert.ok(!f.started.includes(next.id));
          response.resolve();
        }
        await t.waitFor(() => assert.ok(f.started.includes(next.id)), { timeout: 5000 });
        assert.deepEqual(f.lease(), lease);
        if (commit === 'late') assert.deepEqual(reads, [fast.id, fast.id]);
        if (commit !== 'held') assert.equal((await readState(receipt)).phase, 'completed');
        response.resolve();
        host.resolve();
        await t.waitFor(() => assert.equal(f.lease(), undefined), { timeout: 5000 });
        assert.equal((await readState(receipt)).phase, 'acked');
        assert.deepEqual(f.started, [slow.id, fast.id, next.id]);
      } finally {
        response.resolve();
        host.resolve();
        stop.abort();
        await running;
      }
    },
  );
}

for (const stolen of [false, true]) {
  const reason = stolen ? 'another receiver taking over' : 'a dropped renewal response';
  test(
    'a parked pickup interrupted by ' + reason + ' relinquishes only its own fence',
    async (t) => {
      const f = await listener(t, false);
      const api = f.ctx.api;
      const close = Promise.withResolvers();
      const host = Promise.withResolvers();
      const launch = t.mock.method(f.engine, 'run', () => host.promise);
      f.engine.close = () => close.resolve();
      const path = '/receiver/lease';
      const renewals = [];
      f.ctx.api = async (target, options) => {
        if (target.path === path && target.method === 'POST') {
          renewals.push(options.headers?.['X-OpenRelay-Receiver']);
          const answer = await api(target, options);
          if (!stolen) throw Object.assign(Error('Lost renewal response'), { status: 503 });
          return answer;
        }
        return api(target, options);
      };
      t.mock.timers.enable({ apis: ['setInterval'] });
      const input = await f.send();
      const watching = f.restart();
      watching.catch(() => {});
      await t.waitFor(() => assert.equal(f.hub.waiting, 1));
      const prior = f.lease();
      const receipt = f.ctx.at('receipts/' + input.id + '.json');
      const queued = await readState(receipt);
      let successor;
      if (stolen) {
        f.db.prepare('UPDATE receiver_leases SET expires_at=0').run();
        await api({ method: 'POST', path }, { body: { holder: crypto.randomUUID() } });
        successor = f.lease();
        assert.notEqual(successor.fence, prior.fence);
      }
      t.mock.timers.tick(30000);
      await close.promise;
      await t.waitFor(() => assert.equal(f.hub.waiting, 0));
      // The failed renewal cancels the HTTP wait before the worker exits.
      host.reject(Error('Stopped before model start'));
      assert.equal(await watching, true);
      assert.deepEqual(renewals, [prior.fence]);
      assert.deepEqual(f.lease(), successor);
      assert.deepEqual(await readState(receipt), queued);
      assert.equal(await readState(f.ctx.at('next.json')), null);
      launch.mock.restore();
      if (!stolen) assert.equal((await f.drain()).acknowledged, 1);
    },
  );
}

// Exercise the real transport and watch loop, without a model or wall-clock
// sleeps. The first wait fails and the fallback stream is unavailable.
async function checkRecovery(t, status, delay) {
  const calls = [];
  const stream = Promise.withResolvers();
  const checked = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const f = await listener(t, false, {
    async fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/receiver/next') {
        calls.push(Date.now());
        if (calls.length === 1)
          return Response.json(
            { error: { message: 'Waiting unavailable' } },
            { status, headers: { 'Retry-After': '4' } },
          );
      }
      if (path === '/api/v1/receiver/events') {
        stream.resolve();
        return Response.json({ error: { message: 'No event stream' } }, { status: 404 });
      }
      const response = await worker.fetch(request, env, ctx);
      const acknowledged = request.headers.get('X-OpenRelay-Ack-Input');
      if (response.ok && acknowledged) delivered.resolve(acknowledged);
      return response;
    },
  });
  t.mock.method(NativeRuntime.prototype, 'run', f.engine.run);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const before = new Set(process.listeners('SIGTERM'));
  const task = watch(f.ctx, async () => {
    const result = await f.drain();
    checked.resolve();
    return result;
  });
  task.catch(() => {});
  try {
    await Promise.all([checked.promise, stream.promise]);
    await settle();
    const message = await f.send();
    t.mock.timers.tick(delay - 1);
    await settle();
    assert.equal(calls.length, 1);
    t.mock.timers.tick(1);
    assert.equal(await delivered.promise, message.id);
    assert.equal(calls[1] - calls[0], delay);
    assert.deepEqual(f.started, [message.id]);
  } finally {
    process.listeners('SIGTERM').find((handler) => !before.has(handler))?.();
    await task;
  }
}

for (const [status, delay] of [
  [408, 4000],
  [429, 4000],
  [503, 4000],
  [404, 300000],
]) {
  test(
    'native pickup resumes after a ' + status + ' even if the fallback stream is unavailable',
    { timeout: 10000 },
    (t) => checkRecovery(t, status, delay),
  );
}

test('a healthy fallback stream suppresses timed interruption scans but still wakes on work', async (t) => {
  const f = await listener(t, false, {
    fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/api/v1/receiver/next')
        return Response.json({}, { status: 404 });
      return worker.fetch(request, env, ctx);
    },
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const before = new Set(process.listeners('SIGTERM'));
  const checks = [];
  const task = watch(f.ctx, async (_engine, deferred) => {
    checks.push(deferred);
    throw new InterruptedMailbox(['msg_pending']);
  });
  task.catch(() => {});
  try {
    // The fallback checks once on entry, then again on the stream's ready event.
    await t.waitFor(() => assert.equal(checks.length, 2), { timeout: 10000 });
    t.mock.timers.tick(15000);
    await settle();
    t.mock.timers.tick(0);
    await settle();
    assert.equal(checks.length, 2);
    await f.send();
    await f.hub.flush();
    await t.waitFor(() => assert.equal(checks.length, 3), { timeout: 10000 });
    const interrupted = new Set(['msg_pending']);
    assert.deepEqual(checks, [undefined, interrupted, interrupted]);
    assert.equal((await forwardCheck(f.ctx.root)).forwarded, true);
    await t.waitFor(() => assert.equal(checks.length, 4), { timeout: 10000 });
    assert.equal(checks[3], undefined, 'a forwarded check reconciles all outstanding inputs');
  } finally {
    process.listeners('SIGTERM').find((handler) => !before.has(handler))?.();
    await task;
  }
});

test('busy and stale fresh reservations remain eligible on the next mailbox scan', async (t) => {
  let stale = false;
  const f = await listener(t, false, {
    async fetch(request, env, ctx) {
      if (stale && new URL(request.url).pathname === '/api/v1/receiver/claim') {
        stale = false;
        const body = await request.json();
        body.messages[0].revision++;
        request = new Request(request, { method: 'POST', body: JSON.stringify(body) });
      }
      return worker.fetch(request, env, ctx);
    },
  });
  const input = await f.send();
  const messages = [{ message_id: input.id, revision: 0 }];
  const attempt = crypto.randomUUID();
  const claim = (action) =>
    f.ctx.api({ method: 'POST', path: '/receiver/claim' }, { body: { action, messages, attempt } });
  let deferred;
  const scan = () => check({ ...f.ctx, nativeEngine: f.engine, deferred });
  const unavailable = (error) => {
    assert.ok(error instanceof InterruptedMailbox && error.retryClaims);
    deferred = error.ids;
    assert.equal(deferred.size, 0);
    return true;
  };
  assert.equal((await claim('claim')).items[0].state, 'claimed');
  await assert.rejects(scan(), unavailable);
  assert.equal((await claim('release')).items[0].state, 'released');
  stale = true;
  await assert.rejects(scan(), unavailable);
  assert.deepEqual(f.started, []);
  assert.equal((await scan()).acknowledged, 1);
  assert.deepEqual(f.started, [input.id]);
});

test('a Retry-After on the first recovery check survives a stream ready event', async (t) => {
  const f = await listener(t, false);
  const api = f.ctx.api;
  let recover = true;
  f.ctx.api = async (target, options) => {
    if (recover && target.path === '/receiver/next') {
      recover = false;
      return { state: 'recover' };
    }
    return api(target, options);
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const before = new Set(process.listeners('SIGTERM'));
  const checks = [];
  const task = watch(f.ctx, async () => {
    checks.push(Date.now());
    if (checks.length === 1)
      throw Object.assign(Error('Slow down'), { status: 429, retryAfter: '35' });
    return { success: true };
  });
  task.catch(() => {});
  try {
    await t.waitFor(() => assert.equal(f.hub.connectionCount(f.connection.principal_id), 1), {
      timeout: 10000,
    });
    t.mock.timers.tick(34999);
    await settle();
    assert.equal(checks.length, 1);
    t.mock.timers.tick(1);
    await settle();
    t.mock.timers.tick(0);
    await settle();
    await t.waitFor(() => assert.equal(checks.length, 2), { timeout: 10000 });
    assert.equal(checks[1] - checks[0], 35000);
  } finally {
    process.listeners('SIGTERM').find((handler) => !before.has(handler))?.();
    await task;
  }
});

test('a native probe between stream attempts preserves the stream Retry-After deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const cooldown = { until: 0 };
  const fetchImpl = t.mock.fn(
    async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
  );
  const open = () =>
    startEventStream({
      identity: { url: 'https://fixture.example.test', token: 'unused' },
      signal: t.signal,
      env: {},
      onWork: () => assert.fail('a throttled stream has no hints'),
      fetchImpl,
      cooldown,
    });
  const first = open();
  await settle();
  await first.close();
  t.mock.timers.tick(1000);
  const second = open();
  try {
    t.mock.timers.tick(58999);
    await settle();
    assert.equal(fetchImpl.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(fetchImpl.mock.callCount(), 2);
  } finally {
    await second.close();
  }
});

async function interrupted(t, isolated, lostResponse = false) {
  const f = await listener(t, isolated);
  const { ctx, connection } = f;
  const holder = crypto.randomUUID();
  const ticket = () => ({ holder, attempt: crypto.randomUUID() });
  const inputs = [];
  let fence;
  async function saveAnswer(key) {
    const message = await f.send(key);
    const body = ticket();
    if (fence) body.active = [inputs[0].id];
    const pickup = await ctx.api(
      { method: 'POST', path: '/receiver/next' },
      { body, headers: fence ? { 'X-OpenRelay-Receiver': fence } : {} },
    );
    assert.equal(pickup.message.id, message.id);
    fence ??= pickup.fence;
    assert.equal(pickup.fence, fence);
    inputs.push(message);
    if (lostResponse && inputs.length === 2) {
      // The server assigned the second slot before the client saw the result.
      const { holder, attempt } = body;
      await writeState(ctx.at('next.json'), { ...connection, proof: { holder, attempt } });
      return;
    }
    await writeState(ctx.at('receipts/' + message.id + '.json'), {
      ...connection,
      message_id: message.id,
      thread_id: message.thread_id,
      phase: 'completed',
      attempt: body.attempt,
      content: 'Saved answer ' + inputs.length,
      reply_notify: 'reply',
    });
  }
  await saveAnswer();
  await writeState(ctx.at('lease.json'), { ...connection, holder, fence });
  if (isolated) {
    await saveAnswer(await f.reviewer());
  } else {
    // The companion request was already waiting, with no assignment.
    await writeState(ctx.at('next.json'), { ...connection, proof: ticket() });
  }
  assert.equal(f.lease().fence, fence);
  return { ...f, inputs };
}

for (const isolated of [false, true]) {
  const crash = isolated ? 'both isolated slots full' : 'a parked serial pickup';
  test(
    'restart with ' + crash + ' delivers saved replies before the abandoned lease expires',
    async (t) => {
      const f = await interrupted(t, isolated);
      assert.equal(await f.restart(), true);
      const result = await f.drain();
      assert.equal(result.acknowledged, f.inputs.length);
      assert.equal(result.model_started, false);
      assert.deepEqual(f.started, []);
      assert.equal(f.lease(), undefined);
      const replies = f.db
        .prepare(
          'SELECT a.reply_to,a.content FROM messages a JOIN messages m ON m.id=a.reply_to WHERE a.sender_id=? ORDER BY m.seq',
        )
        .all(f.ctx.identity.principal_id);
      assert.deepEqual(
        replies.map((r) => [r.reply_to, JSON.parse(r.content)]),
        f.inputs.map((m, i) => [m.id, 'Saved answer ' + (i + 1)]),
      );
    },
  );
}

test('a committed companion pickup with a lost response survives retirement of the old lease', async (t) => {
  const f = await interrupted(t, true, true);
  assert.equal(await f.restart(), true);
  const result = await f.drain();
  assert.equal(result.acknowledged, 2);
  assert.deepEqual(f.started, [f.inputs[1].id]);
  assert.equal(f.lease(), undefined);
  const linked = f.db
    .prepare(
      'SELECT message_seq FROM delivery_turns WHERE reply_id IS NOT NULL ORDER BY message_seq',
    )
    .all();
  assert.deepEqual(
    linked.map((row) => row.message_seq),
    f.inputs.map((m) => m.seq),
  );
});

test('restart with a stale lease journal preserves a different receiver’s live fence', async (t) => {
  const f = await interrupted(t, false);
  f.db.prepare('UPDATE receiver_leases SET expires_at=0').run();
  const holder = crypto.randomUUID();
  const { fence } = await f.ctx.api(
    { method: 'POST', path: '/receiver/lease' },
    { body: { holder } },
  );
  assert.equal(f.lease().holder, holder);
  await f.restart();
  assert.equal(f.lease().holder, holder);
  assert.equal(f.lease().fence, fence);
  assert.equal(
    f.db.prepare('SELECT count(*) n FROM delivery_turns WHERE reply_id IS NOT NULL').get().n,
    0,
  );
});

test('a proxy 429 before lease handoff lets the fallback answer immediately', async (t) => {
  let blocked;
  const f = await listener(t, false, {
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/api/v1/receiver/next') {
        const body = await request.clone().json();
        if (body.release) {
          blocked = body;
          return Response.json(
            { error: { code: 'busy', message: 'Proxy limit' } },
            { status: 429 },
          );
        }
      }
      return worker.fetch(request, env, ctx);
    },
  });
  const first = await f.send();
  assert.equal(await f.restart(), false);
  assert.equal(blocked.resume, false);
  assert.equal(f.lease(), undefined);
  assert.equal(await readState(f.ctx.at('next.json')), null);
  const later = await f.send();
  assert.equal((await f.drain()).acknowledged, 1);
  assert.deepEqual(f.started, [first.id, later.id]);
});

for (const retry of ['unavailable', 'busy']) {
  test(
    'a buffered request cannot take work after the retry is ' + retry + ' behind another receiver',
    async (t) => {
      const f = await listener(t, false);
      const api = f.ctx.api;
      const holder = crypto.randomUUID();
      const path = '/receiver/lease';
      const { fence } = await api({ method: 'POST', path }, { body: { holder } });
      const input = await f.send();
      let buffered;
      let retried = false;
      f.ctx.api = async (target, options) => {
        if (target.path !== '/receiver/next') return api(target, options);
        if (!buffered) {
          // The proxy reports an error, but may still forward the original
          // request even after the caller has switched to the fallback.
          buffered = options;
          throw Object.assign(Error('Proxy deadline'), { status: 503 });
        }
        if (options.body.attempt === buffered.body.attempt) {
          retried = true;
          if (retry === 'busy') return api(target, options);
        }
        throw Object.assign(Error('Pickup route unavailable'), { status: 404 });
      };
      await f.restart();
      assert.ok(retried);
      assert.equal(f.lease().fence, fence);
      await api({ method: 'DELETE', path }, { body: { holder, fence } });
      const late = await api(
        { method: 'POST', path: '/receiver/next' },
        { ...buffered, signal: t.signal },
      );
      assert.notEqual(late.state, 'claimed');
      assert.equal(f.lease(), undefined);
      assert.equal((await f.drain()).acknowledged, 1);
      assert.deepEqual(f.started, [input.id]);
    },
  );
}

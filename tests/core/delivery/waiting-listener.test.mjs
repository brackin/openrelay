// Exercise the installed watch path with a real server, SQLite and a disposable Hermes process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { automation } from '../../../scripts/listener/automation.mjs';
import { NativePeer } from '../../../scripts/listener/native-peer.mjs';
import { isolatedWorkspace } from '../../../scripts/listener/recipes.mjs';
import { readState, writeState } from '../../../scripts/shared/private-state.mjs';
import { installNativeHost } from '../../helpers/native-host.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { worker } from '../../helpers/worker.mjs';

async function fixture(t, isolated, handler = worker) {
  const { root, app, url, call, owner } = await deliveryFixture(t, { autoStart: false, handler });
  const agent = (name) => call('/agents', owner.access_key, { name });
  const { principal, token } = await agent('Reporter');
  const other = await agent('Reviewer');
  const profile = join(root, 'profile.json');
  const state = profile + '.automation';
  const host = join(root, 'host');
  const runner = join(state, 'runner.json');
  const env = {
    HOME: root,
    OPENRELAY_CONFIG: profile,
    HOST: 'hermes',
    RESPONSE: 'Answer',
    TRACE_FILE: join(root, 'trace'),
  };
  const identity = { url, token: token.token, principal_id: principal.id };
  await installNativeHost(host);
  await writeState(profile, identity);
  await writeState(runner, {
    mode: 'native',
    argv: [host],
    result_protocol: 'hermes',
    cwd: isolated ? await isolatedWorkspace(env, identity) : root,
    ...(isolated && { isolated_workspace: true }),
    timeout_seconds: 30,
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner, delivery_mode: 'native' });
  async function send(content, key = owner.access_key) {
    const { message } = await call(
      '/messages',
      key,
      { to: [principal.id], type: 'text', content },
      { send: true },
    );
    return message;
  }
  const db = app.database;
  const lease = db.prepare('SELECT 1 FROM receiver_leases WHERE principal_id=?');
  const lock = join(state, 'lock.json');
  const released = () => !existsSync(lock) && !lease.get(principal.id);
  const replies = db.prepare(`SELECT d.message_seq FROM messages m
    JOIN delivery_turns w ON w.reply_id=m.id
    JOIN deliveries d USING(message_seq, recipient_id)
    WHERE m.sender_id=? AND d.acked_at IS NOT NULL AND d.settled=0 ORDER BY m.seq`);
  return {
    env,
    state,
    send,
    ack: (id) => call('/messages/' + id + '/ack', identity.token, {}),
    db,
    id: principal.id,
    other: other.token.token,
    readyWhileBusy: () =>
      app.agentEvents.waiting === 1 && existsSync(lock) && lease.get(principal.id),
    idle: () => app.agentEvents.waiting === 1 && released(),
    streaming: () => app.agentEvents.connectionCount(principal.id) === 1,
    disconnected: () => app.agentEvents.connectionCount(principal.id) === 0 && released(),
    answered: () => replies.all(principal.id).map((r) => r.message_seq),
  };
}

// Hold the first real ACP response at the transport boundary until explicitly released.
// Assertions about concurrency depend on committed replies, never on a race between timers.
function holdFirstResponse(t) {
  const release = Promise.withResolvers();
  let held = false;
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', async function (method, ...args) {
    const answer = await request.call(this, method, ...args);
    if (!held && method === 'session/prompt') {
      held = true;
      await release.promise;
    }
    return answer;
  });
  return { held: () => held, release: release.resolve };
}

async function withWatch(t, f, work) {
  const previous = new Set(process.listeners('SIGTERM'));
  const watch = automation(['watch'], { env: f.env, cli: resolve('cli/openrelay.mjs') });
  watch.catch(() => {});
  const until = (ready, label) =>
    t.waitFor(() => assert.ok(ready(), label), { interval: 15, timeout: 15000 });
  try {
    await until(
      f.idle,
      'listener armed the waiting pickup without holding the lease or check lock',
    );
    await work(until);
  } finally {
    // Only signal this listener. Other test infrastructure may have its own handlers.
    const stop = process.listeners('SIGTERM').find((handler) => !previous.has(handler));
    stop?.();
    await watch;
  }
  await until(f.disconnected, 'shutdown released the lease, lock and waiter');
}

async function checkTurns(until, f, gate, isolated) {
  const first = await f.send('First question');
  await until(gate.held, 'first ACP prompt completed');
  await until(f.readyWhileBusy, 'the next pickup is already waiting during the host turn');
  const followup = await f.send('Follow-up question');
  const other = await f.send('Independent question', f.other);
  assert.equal(first.thread_id, followup.thread_id);
  assert.notEqual(first.thread_id, other.thread_id);
  if (isolated) await until(() => f.answered().includes(other.seq), 'independent reply and ACK');
  assert.deepEqual(f.answered(), isolated ? [other.seq] : []);
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM message_reads WHERE message_seq=? AND principal_id=?')
      .get(followup.seq, f.id),
    undefined,
  );
  gate.release();
  await until(() => f.answered().length === 3 && f.idle(), 'listener rearmed after the burst');
  const warm = await f.send('One more question');
  await until(() => f.answered().length === 4 && f.idle(), 'warm reply and ACK');
  const expected = isolated ? [other, first, followup, warm] : [first, followup, other, warm];
  assert.deepEqual(
    f.answered(),
    expected.map((m) => m.seq),
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(f.id).n, 4);
  await checkHost(f, isolated, isolated ? [first, other, followup, warm] : expected, other.id);
}

async function hostEvents(f) {
  return (await readFile(f.env.TRACE_FILE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function checkHost(f, isolated, expected, otherId) {
  const events = await hostEvents(f);
  assert.equal(events.filter((e) => e.method === 'session/new').length, 2);
  const prompts = events
    .filter((e) => e.method === 'session/prompt')
    .map(({ pid, params }) => ({
      id: JSON.parse(params.prompt[0].text.split('Incoming message: ').at(-1)).id,
      pid,
      session: params.sessionId,
    }));
  assert.deepEqual(
    prompts.map((p) => p.id),
    expected.map((m) => m.id),
  );
  assert.equal(new Set(prompts.map((p) => p.pid)).size, isolated ? 2 : 1);
  const own = prompts.filter((p) => p.id !== otherId);
  assert.equal(new Set(own.map((p) => p.pid + '/' + p.session)).size, 1);
  const status = await readState(join(f.state, 'last-model.json'));
  assert.equal(status.transport, 'waiting');
  for (const key of ['pending_ms', 'queue_ms', 'host_ms', 'delivery_ms'])
    assert.ok(Number.isInteger(status.timings[key]) && status.timings[key] >= 0, key);
}

for (const isolated of [true, false]) {
  const behavior = isolated
    ? 'answers a different chat while the first is busy'
    : 'keeps a shared workspace serial';
  test('waiting native watch ' + behavior + ' and reuses warm sessions', async (t) => {
    const f = await fixture(t, isolated);
    const gate = holdFirstResponse(t);
    await withWatch(t, f, (until) => checkTurns(until, f, gate, isolated).finally(gate.release));
  });
}

test('a lost pickup response resumes the original claim with just one Hermes turn', async (t) => {
  const claims = [];
  const writes = [];
  let saved;
  const f = await fixture(t, false, {
    async fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      if (request.headers.has('X-OpenRelay-Turn'))
        writes.push([path, request.headers.get('X-OpenRelay-Ack-Input')]);
      if (path !== '/api/v1/receiver/next' || claims.length >= 2)
        return worker.fetch(request, env, ctx);
      const { holder, attempt, resume } = await request.clone().json();
      const response = await worker.fetch(request, env, ctx);
      const result = await response.clone().json();
      if (result.state !== 'claimed') return response;
      claims.push({ holder, attempt, resume, input: result.message.id, fence: result.fence });
      if (claims.length === 2) return response;
      // The server already committed this claim. Drop only the response.
      saved = await readState(join(f.state, 'next.json'));
      return Response.json(
        { error: { code: 'unavailable', message: 'Lost response' } },
        { status: 503 },
      );
    },
  });
  await withWatch(t, f, async (until) => {
    const input = await f.send('Recover this reply');
    await until(() => f.answered().length === 1 && f.idle(), 'recovered reply and ACK');
    assert.deepEqual(f.answered(), [input.seq]);
    assert.deepEqual(writes, [['/api/v1/messages', input.id]], 'reply and ACK share one request');
    assert.equal(claims.length, 2);
    assert.equal(claims[0].resume, false);
    assert.equal(claims[0].input, input.id);
    assert.equal(claims[0].attempt, saved.proof.attempt);
    assert.equal(claims[0].holder, saved.proof.holder);
    assert.deepEqual(claims[1], { ...claims[0], resume: true });
    assert.equal((await hostEvents(f)).filter((e) => e.method === 'session/prompt').length, 1);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(f.id).n, 1);
  });
});

for (const outage of ['before pickup', 'after commit']) {
  test('a broken pickup route ' + outage + ' falls back without losing work', async (t) => {
    let attempts = 0;
    let confirmed = false;
    const f = await fixture(t, false, {
      async fetch(request, env, ctx) {
        const path = new URL(request.url).pathname;
        if (path !== '/api/v1/receiver/next') return worker.fetch(request, env, ctx);
        if (++attempts > 1) {
          const body = await request.clone().json();
          confirmed = body.resume && body.wait_ms === 0;
          return Response.json(
            { error: { code: 'not_found', message: 'Proxy has no route.' } },
            { status: 404 },
          );
        }
        if (outage === 'after commit') await worker.fetch(request, env, ctx);
        return Response.json(
          { error: { code: 'unavailable', message: 'Proxy cut the connection.' } },
          { status: 503 },
        );
      },
    });
    const first = await f.send('Recover this reply');
    const previous = new Set(process.listeners('SIGTERM'));
    const watch = automation(['watch'], { env: f.env, cli: resolve('cli/openrelay.mjs') });
    watch.catch(() => {});
    try {
      await t.waitFor(() => assert.deepEqual(f.answered(), [first.seq]), {
        timeout: 8000,
        interval: 25,
      });
      assert.ok(confirmed);
      assert.equal((await hostEvents(f)).filter((e) => e.method === 'session/prompt').length, 1);
    } finally {
      process.listeners('SIGTERM').find((handler) => !previous.has(handler))?.();
      await watch;
    }
  });
}

test('a transient idle failure re-arms waiting without switching to SSE', async (t) => {
  const waits = [];
  const f = await fixture(t, false, {
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/api/v1/receiver/next') {
        waits.push((await request.clone().json()).wait_ms);
        if (waits.length === 1)
          return Response.json(
            { error: { code: 'unavailable', message: 'Restarting' } },
            { status: 503 },
          );
      }
      return worker.fetch(request, env, ctx);
    },
  });
  await withWatch(t, f, async (until) => {
    assert.deepEqual(waits, [20000, 0, 20000]);
    const input = await f.send('After a short outage');
    await until(() => f.answered().length === 1 && f.idle(), 'warm receiver rearmed after outage');
    assert.deepEqual(f.answered(), [input.seq]);
  });
});

test('a lost turn and unavailable stream still allow unrelated replies and eventual rearm', async (t) => {
  let probes = 0,
    streams = 0,
    prompts = 0;
  const f = await fixture(t, false, {
    async fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/receiver/events') {
        streams++;
        return Response.json({}, { status: 404 });
      }
      if (path === '/api/v1/probe' && ++probes === 2)
        return Response.json({}, { status: 429, headers: { 'Retry-After': '35' } });
      return worker.fetch(request, env, ctx);
    },
  });
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', async function (method, ...args) {
    if (method === 'session/prompt' && ++prompts === 1) throw Error('Lost prompt confirmation');
    return request.call(this, method, ...args);
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
    t.mock.timers.tick(0);
    await settle();
  };
  await withWatch(t, f, async (until) => {
    const lost = await f.send('Interrupted');
    await until(() => streams === 1 && probes === 1 && f.disconnected(), 'interruption reported');
    const other = await f.send('Independent question', f.other);
    await advance(2000);
    await until(() => probes === 2 && f.disconnected(), 'fallback rate limited');
    await advance(34999);
    assert.equal(probes, 2);
    await advance(1);
    await until(() => f.answered().includes(other.seq) && f.disconnected(), 'fallback delivered');
    assert.deepEqual(f.answered(), [other.seq]);
    assert.equal(prompts, 2);
    assert.equal((await readState(join(f.state, 'receipts', lost.id + '.json'))).phase, 'running');
    await f.ack(lost.id);
    await advance(8000);
    await until(() => probes === 4 && f.disconnected(), 'settlement observed');
    await advance(0);
    await until(f.idle, 'waiting rearmed');
    assert.equal(streams, 1);
    assert.equal(prompts, 2);
  });
});

test('a failed turn wakes the parked pickup for safe receipt recovery', async (t) => {
  const f = await fixture(t, false);
  const started = Promise.withResolvers();
  let first = true;
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', async function (method, ...args) {
    if (method === 'session/prompt' && first) {
      first = false;
      await started.promise;
      throw Error('Host lost the response after acceptance');
    }
    return request.call(this, method, ...args);
  });
  try {
    await withWatch(t, f, async (until) => {
      const lost = await f.send('Interrupted');
      await until(() => !first && f.readyWhileBusy(), 'original turn running');
      const other = await f.send('Other question', f.other);
      await until(f.readyWhileBusy, 'standby pickup parked');
      started.resolve();
      await until(
        () => f.answered().includes(other.seq),
        'other conversation answered before the 20s idle timeout',
      );
      assert.deepEqual(f.answered(), [other.seq]);
      assert.equal(
        f.db
          .prepare('SELECT acked_at FROM deliveries WHERE recipient_id=? AND message_seq=?')
          .get(f.id, lost.seq).acked_at,
        null,
      );
    });
  } finally {
    started.resolve();
  }
});

for (const delayed of [false, true]) {
  test(
    'a late send response allows a follow-up ' + (delayed ? 'after draining' : 'already queued'),
    async (t) => {
      let drained = false;
      const unblock = Promise.withResolvers();
      let held = false;
      const f = await fixture(t, false, {
        async fetch(request, env, ctx) {
          const response = await worker.fetch(request, env, ctx);
          if (delayed && new URL(request.url).pathname === '/api/v1/receiver/next' && response.ok) {
            const result = await response.clone().json();
            if (result.state === 'drained') drained = true;
          }
          if (!held && request.headers.has('X-OpenRelay-Ack-Input')) {
            held = true;
            await unblock.promise;
          }
          return response;
        },
      });
      await withWatch(t, f, async (until) => {
        try {
          const first = await f.send('Answer this first');
          if (delayed)
            await until(
              () => drained,
              'listener saw the server commit despite missing HTTP confirmation',
            );
          const second = await f.send('Then answer this');
          await until(
            () => f.answered().length === 2,
            'second reply committed while earlier response was in flight',
          );
          assert.ok(held);
          assert.deepEqual(f.answered(), [first.seq, second.seq]);
        } finally {
          unblock.resolve();
        }
        await until(f.idle, 'idle after delayed response');
      });
    },
  );
}

test('a forwarded check lets other chats run and checks the mailbox once idle', async (t) => {
  const f = await fixture(t, true);
  const gate = holdFirstResponse(t);
  await withWatch(t, f, async (until) => {
    try {
      await f.send('Slow question');
      await until(() => gate.held() && f.readyWhileBusy(), 'first turn running');
      const result = await automation(['run'], { env: f.env, cli: resolve('cli/openrelay.mjs') });
      assert.equal(result.forwarded, true);
      const other = await f.send('Independent question', f.other);
      await until(() => f.answered().includes(other.seq), 'other chat replied before release');
      assert.deepEqual(f.answered(), [other.seq]);
    } finally {
      gate.release();
    }
    await until(() => f.answered().length === 2 && f.idle(), 'listener rearmed after check');
    const status = await readState(join(f.state, 'status.json'));
    assert.equal(status.success, true);
    assert.equal(status.model_started, false);
  });
});

test('a forwarded manual check interrupts an idle pickup and rearms the same listener', async (t) => {
  const f = await fixture(t, false);
  await withWatch(t, f, async (until) => {
    const result = await automation(['run'], { env: f.env, cli: resolve('cli/openrelay.mjs') });
    assert.equal(result.forwarded, true);
    await until(
      () => existsSync(join(f.state, 'status.json')) && f.idle(),
      'manual check ran before idle timeout',
    );
    const status = await readState(join(f.state, 'status.json'));
    assert.equal(status.success, true);
    assert.equal(status.model_started, false);
    const input = await f.send('Still receiving');
    await until(() => f.answered().length === 1 && f.idle(), 'rearmed');
    assert.deepEqual(f.answered(), [input.seq]);
  });
});

test('a proxy that rejects only long waits falls back after one restart', async (t) => {
  const calls = [];
  const f = await fixture(t, false, {
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/api/v1/receiver/next') {
        const { wait_ms } = await request.clone().json();
        calls.push(wait_ms);
        if (wait_ms)
          return Response.json(
            { error: { code: 'timeout', message: 'Proxy timeout' } },
            { status: 503 },
          );
      }
      return worker.fetch(request, env, ctx);
    },
  });
  const previous = new Set(process.listeners('SIGTERM'));
  const watch = automation(['watch'], { env: f.env, cli: resolve('cli/openrelay.mjs') });
  watch.catch(() => {});
  try {
    await t.waitFor(() => assert.ok(f.streaming()), { timeout: 8000, interval: 20 });
    assert.deepEqual(calls, [20000, 0, 20000, 0]);
    const input = await f.send('Use the stream');
    await t.waitFor(() => assert.deepEqual(f.answered(), [input.seq]), {
      timeout: 8000,
      interval: 20,
    });
  } finally {
    process.listeners('SIGTERM').find((handler) => !previous.has(handler))?.();
    await watch;
  }
});

for (const timing of ['before', 'after']) {
  test('a stalled send ' + timing + ' commit retries only the saved answer', async (t) => {
    const resume = Promise.withResolvers();
    const completed = Promise.withResolvers();
    const requests = [];
    const f = await fixture(t, false, {
      async fetch(request, env, ctx) {
        if (!request.headers.has('X-OpenRelay-Ack-Input')) return worker.fetch(request, env, ctx);
        requests.push({
          key: request.headers.get('Idempotency-Key'),
          body: await request.clone().text(),
        });
        if (requests.length > 1) return worker.fetch(request, env, ctx);
        // Model a proxy holding either the incoming request or its confirmation.
        if (timing === 'before') await resume.promise;
        const response = await worker.fetch(request, env, ctx);
        if (timing === 'after') await resume.promise;
        completed.resolve(response.status);
        return response;
      },
    });
    await withWatch(t, f, async (until) => {
      try {
        const input = await f.send('Please answer only once');
        await until(
          () => requests.length === 2 && f.idle(),
          'retry completes before the original 30s deadline',
        );
        assert.equal(requests[0].key, 'native-reply-' + input.id);
        assert.deepEqual(requests[0], requests[1]);
        resume.resolve();
        // An old copy carries the retired receiver fence after handoff.
        assert.equal(await completed.promise, timing === 'before' ? 409 : 201);
        assert.deepEqual(f.answered(), [input.seq]);
        assert.equal((await hostEvents(f)).filter((e) => e.method === 'session/prompt').length, 1);
        assert.equal(
          f.db.prepare('SELECT COUNT(*) n FROM messages WHERE sender_id=?').get(f.id).n,
          1,
        );
      } finally {
        resume.resolve();
      }
    });
  });
}

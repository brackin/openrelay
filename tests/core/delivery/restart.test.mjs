// Reconstruct crash boundaries with committed server claims and saved final answers.
// No process or model is running during recovery. The lease is still live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { check } from '../../../scripts/listener/check.mjs';
import { listenerContext } from '../../../scripts/listener/context.mjs';
import { watchNative } from '../../../scripts/listener/native-watch.mjs';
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
        .prepare('SELECT reply_to,content FROM messages WHERE sender_id=? ORDER BY seq')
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

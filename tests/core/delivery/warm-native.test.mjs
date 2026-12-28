import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { installNativeHost } from '../../helpers/native-host.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { InterruptedTurn, NativePeer } from '../../../scripts/listener/native-peer.mjs';
import { drainNative } from '../../../scripts/listener/native-mailbox.mjs';

async function setup(t, host, options = {}) {
  const root = await tempDirectory(t, 'relay-warm-');
  const cli = join(root, 'fake-host');
  await installNativeHost(cli);
  const runner = {
    mode: 'native',
    cwd: root,
    argv: [cli],
    result_protocol: host,
    timeout_seconds: 3600,
    ...(host === 'openclaw' ? { agent_id: 'studio' } : {}),
  };
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    HOST: host,
    TRACE_FILE: join(root, 'events'),
    GATEWAY: options.gateway ?? 'local',
  };
  const identity = options.identity ?? {
    url: 'https://test.example',
    principal_id: 'agt_one',
    token: 'fixture',
  };
  const engine = new NativeRuntime({
    runner,
    root,
    identity,
    env,
    spawnPeer(argv, settings) {
      const peer = new NativePeer(argv, settings);
      if (options.onEvent) peer.listeners.add(options.onEvent);
      return peer;
    },
  });
  t.after(() => engine.close());
  const events = async () =>
    (await readFile(join(root, 'events'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const run = (i, thread = 'one', extra = {}) =>
    engine.run({
      message: { id: 'msg_' + i, thread_id: 'thr_' + thread, content: 'Private request' },
      thread: {
        id: 'thr_' + thread,
        members: [{ id: 'agt_one', name: 'Member', avatar: 'embedded-media' }],
      },
      checkpoint: { phase: 'queued', save: async () => {} },
      fresh: true,
      ...extra,
    });
  return { root, engine, events, run, identity };
}

const idle = 15 * 60_000;
for (const host of ['hermes', 'opencode', 'openclaw', 'codex', 'claude']) {
  test(
    host + ' reuses one live worker, extends its idle window and resumes the exact session',
    async (t) => {
      const { engine, run, events } = await setup(t, host);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      assert.equal(await run(1), 'Confirmed.');
      t.mock.timers.tick(idle - 1);
      // Expiry while a turn is active must never kill the process or a queued follow-up.
      const checkpoint = { phase: 'queued', save: async () => t.mock.timers.tick(idle + 1) };
      assert.deepEqual(await Promise.all([run(2, 'one', { checkpoint }), run(3)]), [
        'Confirmed.',
        'Confirmed.',
      ]);
      t.mock.timers.tick(idle - 1);
      const starts = (rows) => rows.filter((row) => row.args && row.args[0] !== 'config');
      assert.equal(starts(await events()).length, 1);
      t.mock.timers.tick(1);
      // Arrive during shutdown. The old exit must not wipe out the next worker.
      assert.equal(await run(4), 'Confirmed.');
      const trace = await events();
      const [first, second] = starts(trace);
      assert.equal(starts(trace).length, 2);
      assert.notEqual(first.pid, second.pid);
      assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
      if (host === 'codex') {
        assert.equal(trace.filter((m) => m.method === 'thread/start').length, 1);
        assert.equal(
          trace.find((m) => m.method === 'thread/resume').params.threadId,
          'conversation',
        );
      } else if (host === 'claude') {
        assert.equal(second.args.at(-2), '--resume');
        assert.equal(second.args.at(-1), first.args.at(-1));
      } else {
        assert.deepEqual(first.args, host === 'openclaw' ? ['acp', '--no-prefix-cwd'] : ['acp']);
        assert.equal(trace.filter((m) => m.method === 'initialize').length, 2);
        const create = trace.filter((m) => m.method === 'session/new');
        assert.equal(create.length, 1);
        assert.deepEqual(create[0].params.mcpServers, []);
        const resume = trace.find(
          (m) => m.method === (host === 'opencode' ? 'session/load' : 'session/resume'),
        );
        assert.equal(resume.params.sessionId, 'session_1');
        if (host === 'openclaw') {
          assert.match(create[0].params._meta.sessionKey, /^agent:studio:openrelay:/);
          assert.equal(resume.params._meta.sessionKey, create[0].params._meta.sessionKey);
          assert.equal(resume.params._meta.requireExistingSession, true);
        }
        const prompts = trace.filter((m) => m.method === 'session/prompt');
        assert.equal(prompts.length, 4);
        assert.deepEqual(
          prompts.map((m) => m.pid),
          [first.pid, first.pid, first.pid, second.pid],
        );
        assert.match(prompts[0].params.prompt[0].text, /Member/);
        assert.doesNotMatch(prompts[0].params.prompt[0].text, /embedded-media/);
      }
      await engine.close();
      assert.throws(() => process.kill(second.pid, 0), { code: 'ESRCH' });
    },
  );
}

test('a disconnected Claude session frees a slot before any warm session is evicted', async (t) => {
  const { engine, run, events } = await setup(t, 'claude');
  for (let i = 1; i <= 4; i++) await run(i, i);
  const workers = [...engine.claude.values()];
  await workers[3].close();
  await run(5, 5);
  for (let i = 1; i <= 3; i++) await run('again' + i, i);
  assert.equal((await events()).filter((e) => e.args).length, 5);
  assert.equal(engine.claude.size, 4);
  assert.ok(workers.slice(0, 3).every((p) => !p.closed));
});

test('resuming a disconnected Claude host refreshes its place in the eviction order', async (t) => {
  const { engine, run, events } = await setup(t, 'claude');
  for (let i = 1; i <= 4; i++) await run(i, i);
  const [first, second] = engine.claude.values();
  await first.close();
  await run('resume', 1);
  await run(5, 5);
  await run('again', 1);
  const hosts = (await events()).filter((e) => e.args);
  assert.equal(hosts.length, 6);
  assert.equal(hosts[4].args.at(-1), hosts[0].args.at(-1));
  assert.ok(second.closed);
});

test('ACP keeps conversations separate and returns only the final text or a completed Hermes tool decision', async (t) => {
  const { run, events } = await setup(t, 'hermes');
  assert.equal(await run(1), 'Confirmed.');
  assert.equal(await run(2, 'two'), 'Confirmed.');
  assert.equal(await run('tool'), '[openrelay:no-reply]');
  const rows = await events();
  assert.equal(rows.filter((m) => m.method === 'initialize').length, 1);
  assert.deepEqual(
    rows.filter((m) => m.method === 'session/prompt').map((m) => m.params.sessionId),
    ['session_1', 'session_2', 'session_1'],
  );
});

test('a busy ACP worker detaches the least recently used conversation and can restore it', async (t) => {
  const { run, events } = await setup(t, 'hermes');
  for (let i = 1; i <= 16; i++) await run(i, i);
  await run('again', 1);
  await run('new', 17);
  await run('restore', 2);
  const trace = await events();
  assert.equal(trace.filter((m) => m.method === 'initialize').length, 1);
  assert.deepEqual(
    trace.filter((m) => m.method === 'session/close').map((m) => m.params.sessionId),
    ['session_2', 'session_3'],
  );
  assert.equal(trace.find((m) => m.method === 'session/resume').params.sessionId, 'session_2');
});

for (const mode of ['crash', 'permission', 'incomplete']) {
  test(
    'ACP ' + mode + ' keeps the accepted turn pending and never retries through the CLI',
    async (t) => {
      const { run, events } = await setup(t, 'hermes');
      const checkpoint = { phase: 'queued', save: async () => {} };
      await assert.rejects(run(mode, 'one', { checkpoint }), /disconnected|did not complete/);
      assert.equal(checkpoint.phase, 'running');
      await assert.rejects(run(mode, 'one', { checkpoint }), /interrupted before its result/);
      const trace = await events();
      if (mode === 'permission')
        assert.deepEqual(trace.find((m) => m.id === 'approval').result.outcome, {
          outcome: 'selected',
          optionId: 'decline',
        });
      assert.deepEqual(
        trace.filter((m) => m.args).map((m) => m.args[0]),
        ['acp'],
      );
      assert.equal(trace.filter((m) => m.method === 'session/prompt').length, 1);
      assert.equal(await run('next'), 'Confirmed.');
    },
  );
}

test('saved ACP bindings never switch transports or accept a different restored ID', async (t) => {
  for (const reason of ['unsupported', 'different']) {
    const { root, engine, run, events } = await setup(t, 'hermes');
    await run(1);
    await engine.close();
    await writeFile(join(root, reason), '');
    await assert.rejects(run(2), /ACP unavailable|session identity changed/);
    const trace = await events();
    assert.equal(trace.filter((m) => m.method === 'session/prompt').length, 1);
    assert.deepEqual(
      trace.filter((m) => m.args).map((m) => m.args[0]),
      ['acp', 'acp'],
    );
  }
});

test('a remote OpenClaw Gateway is never given local work', async (t) => {
  const { run, events } = await setup(t, 'openclaw', { gateway: 'remote' });
  assert.equal(await run(1), 'Local reply');
  assert.equal(await run(2), 'Local reply');
  const args = (await events()).filter((m) => m.args).map((m) => m.args);
  assert.deepEqual(
    args.map((a) => a[0]),
    ['config', 'agent', 'agent'],
  );
  assert.equal(
    args[1][args[1].indexOf('--session-id') + 1],
    args[2][args[2].indexOf('--session-id') + 1],
  );
});

test(
  'an OpenClaw gateway probe drains its answer and stops helpers holding its pipes',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, run, events } = await setup(t, 'openclaw');
    await writeFile(join(root, 'gateway-helper'), '');
    const groups = [];
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL') groups.push(-pid);
      return kill(pid, signal);
    });
    assert.equal(await run(1), 'Confirmed.');
    const [config, host] = await events();
    assert.equal(config.args[0], 'config');
    assert.equal(host.args[0], 'acp');
    assert.deepEqual(groups, [config.pid]);
  },
);

test('cancelling an OpenClaw gateway probe leaves the turn queued', async (t) => {
  const { root, run, events } = await setup(t, 'openclaw');
  await writeFile(join(root, 'gateway-wait'), '');
  const controller = new AbortController();
  const checkpoint = { phase: 'queued', save: async () => {} };
  const pending = assert.rejects(run(1, 'one', { signal: controller.signal, checkpoint }), {
    name: 'AbortError',
  });
  await t.waitFor(async () => assert.equal((await events())[0].args[0], 'config'));
  controller.abort();
  await pending;
  assert.equal(checkpoint.phase, 'queued');
  const trace = await events();
  assert.equal(trace.length, 1);
  assert.throws(() => process.kill(trace[0].pid, 0), { code: 'ESRCH' });
});

for (const reason of ['shutdown', 'timeout']) {
  test(
    'ACP cancels an active prompt on ' + reason + ' and leaves uncertain work interrupted',
    { timeout: 15000 },
    async (t) => {
      const started = Promise.withResolvers();
      const { engine, run, events } = await setup(t, 'hermes', {
        onEvent: (event) => {
          if (event.params?.update?.content?.text === 'Partial answer') started.resolve();
        },
      });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const checkpoint = { phase: 'queued', save: async () => {} };
      const result = assert.rejects(run('wait', 'one', { checkpoint }), /disconnected|timed out/);
      await started.promise;
      if (reason === 'shutdown') await engine.close();
      else t.mock.timers.tick(engine.runner.timeout_seconds * 1000);
      await result;
      assert.equal(checkpoint.phase, 'running');
      const trace = await events();
      assert.deepEqual(
        trace.filter((m) => m.method === 'session/cancel').map((m) => m.params.sessionId),
        ['session_1'],
      );
      await assert.rejects(run('wait', 'one', { checkpoint }), /interrupted before its result/);
    },
  );
}

test('a cancelled checkpoint before an ACP prompt is safe to requeue', async (t) => {
  const { run, events } = await setup(t, 'hermes');
  const controller = new AbortController();
  const checkpoint = { phase: 'queued', save: async () => controller.abort() };
  await assert.rejects(
    run(1, 'one', { checkpoint, signal: controller.signal }),
    /before native acceptance/,
  );
  assert.equal(checkpoint.phase, 'queued');
  assert.equal(
    (await events()).some((m) => m.method === 'session/prompt'),
    false,
  );
  assert.equal(await run(1), 'Confirmed.');
});

test('two mailbox drains reuse Hermes and an interrupted third delivery cannot produce another reply', async (t) => {
  const { url, owner, call, app } = await deliveryFixture(t);
  const agent = await call('/agents', owner.access_key, { name: 'Fixture' });
  const identity = { url, principal_id: agent.principal.id, token: agent.token.token };
  const { root, engine, events } = await setup(t, 'hermes', { identity });
  const drain = () => drainNative({ root, engine, identity });
  const send = async () =>
    (
      await call(
        '/messages',
        owner.access_key,
        { to: [identity.principal_id], type: 'text', content: 'Please confirm.' },
        { send: true },
      )
    ).message;
  const replies = app.database.prepare(
    'SELECT content FROM messages WHERE sender_id=? AND reply_to=?',
  );
  for (let i = 0; i < 2; i++) {
    const m = await send();
    assert.equal((await drain()).acknowledged, 1);
    assert.deepEqual(
      replies.all(identity.principal_id, m.id).map((r) => JSON.parse(r.content)),
      ['Confirmed.'],
    );
    assert.equal(
      JSON.parse(await readFile(join(root, 'receipts', m.id + '.json'), 'utf8')).phase,
      'acked',
    );
  }
  await writeFile(join(root, 'crash'), '');
  const third = await send();
  await assert.rejects(drain(), /disconnected/);
  await assert.rejects(drain(), /Interrupted deliveries/);
  assert.equal(replies.all(identity.principal_id, third.id).length, 0);
  const messages = (await call('/inbox', identity.token)).items;
  assert.deepEqual(
    messages.map((m) => m.id),
    [third.id],
  );
  assert.equal((await readdir(join(root, 'sessions'))).length, 1);
  const trace = await events();
  assert.equal(trace.filter((m) => m.method === 'session/prompt').length, 3);
  assert.equal(trace.filter((m) => m.method === 'initialize').length, 1);
});

// Route one management call to an unanswered fixture method. This exercises the
// actual peer timer without stalling a model turn or waiting on wall-clock time.
function stallOnce(t, method) {
  const started = Promise.withResolvers();
  let held = false;
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', function (name, params, timeout) {
    if (name === method && !held) {
      held = true;
      started.resolve(timeout ?? this.timeout);
      return request.call(this, 'fixture/unanswered', {}, timeout);
    }
    return request.call(this, name, params, timeout);
  });
  return started.promise;
}

test(
  'a stalled idle ACP eviction reconnects before accepting the next prompt once',
  { timeout: 15000 },
  async (t) => {
    const { run, events } = await setup(t, 'hermes');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (let i = 1; i <= 16; i++) await run(i, i);
    const started = stallOnce(t, 'session/close');
    const next = run(17, 17);
    assert.equal(await started, 2000);
    t.mock.timers.tick(2000);
    assert.equal(await next, 'Confirmed.');
    const trace = await events();
    assert.equal(trace.filter((e) => e.method === 'initialize').length, 2);
    assert.equal(trace.filter((e) => e.method === 'session/prompt').length, 17);
  },
);

for (const stage of ['initialize', 'session/new', 'session/resume', 'session/load']) {
  test(
    'a stalled ACP ' + stage + ' keeps the input queued and allows immediate recovery',
    { timeout: 15000 },
    async (t) => {
      const { run, engine, events } = await setup(
        t,
        stage === 'session/load' ? 'opencode' : 'hermes',
      );
      const saved = stage !== 'session/new';
      if (saved) {
        await run(1);
        await engine.close();
      }
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const checkpoint = { phase: 'queued', save: async () => {} };
      const started = stallOnce(t, stage);
      const failure = assert.rejects(run(2, 'one', { checkpoint }), /timed out|ACP unavailable/);
      const limit = stage === 'initialize' ? 15000 : 30000;
      assert.equal(await started, limit);
      t.mock.timers.tick(limit);
      await failure;
      assert.equal(checkpoint.phase, 'queued');
      assert.equal(await run(2, 'one', { checkpoint }), 'Confirmed.');
      const trace = await events();
      const prompts = trace.filter((e) => e.method === 'session/prompt');
      assert.equal(prompts.length, saved ? 2 : 1);
      assert.ok(prompts.every((e) => e.params.sessionId === 'session_1'));
      assert.equal(trace.filter((e) => e.method === 'session/new').length, 1);
    },
  );
}

test('a mismatched ACP resume leaves that input pending and lets the next DM finish', async (t) => {
  const { url, owner, call } = await deliveryFixture(t, { autoStart: false });
  const receiver = await call('/agents', owner.access_key, { name: 'Reporter' });
  const sender = await call('/agents', owner.access_key, { name: 'Reviewer' });
  const identity = { url, principal_id: receiver.principal.id, token: receiver.token.token };
  const { root, engine, events } = await setup(t, 'hermes', { identity });
  const drain = () => drainNative({ root, engine, identity });
  const send = async (token) =>
    (
      await call(
        '/messages',
        token,
        {
          to: [identity.principal_id],
          type: 'text',
          content: 'Please confirm.',
        },
        { send: true },
      )
    ).message;

  const first = await send(owner.access_key);
  assert.equal((await drain()).acknowledged, 1);
  await engine.close();
  await writeFile(join(root, 'different'), '');
  const blocked = await send(owner.access_key);
  const healthy = await send(sender.token.token);
  assert.equal(first.thread_id, blocked.thread_id);
  assert.notEqual(healthy.thread_id, blocked.thread_id);
  await assert.rejects(
    drain(),
    (error) => error instanceof InterruptedTurn && error.message.includes(blocked.id),
  );

  const inbox = await call('/inbox', identity.token);
  assert.deepEqual(
    inbox.items.map((m) => m.id),
    [blocked.id],
  );
  const prompts = (await events()).filter((e) => e.method === 'session/prompt');
  assert.deepEqual(
    prompts.map((e) => JSON.parse(e.params.prompt[0].text.split('Incoming message: ').at(-1)).id),
    [first.id, healthy.id],
  );
});

test('a reused ACP session ID interrupts the new conversation before the prompt', async (t) => {
  const { run, events } = await setup(t, 'hermes');
  await run(1, 'one');
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', function (method, ...args) {
    if (method === 'session/new') return Promise.resolve({ sessionId: 'session_1' });
    return request.call(this, method, ...args);
  });
  await assert.rejects(
    run(2, 'two'),
    (error) =>
      error instanceof InterruptedTurn && /reused another conversation/.test(error.message),
  );
  assert.equal((await events()).filter((e) => e.method === 'session/prompt').length, 1);
});

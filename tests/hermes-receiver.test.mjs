import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createReceiver,
  runListener,
  verifyWebhook,
  WakeQueue,
} from '../deploy/hermes/receiver.mjs';
import { runHermes, validateHermesResult } from '../deploy/hermes/run-hermes.mjs';

const secret = 'whsec_' + Buffer.alloc(32, 17).toString('base64');
function signed(body, now, id = body.eventId ?? 'verification_fixture') {
  const raw = JSON.stringify(body),
    stamp = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${id}.${stamp}.${raw}`)
    .digest('base64');
  return {
    raw,
    headers: {
      'Content-Type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': stamp,
      'webhook-signature': 'v1,' + signature,
    },
  };
}
const event = (id) => ({
  eventId: 'evt_' + id,
  name: 'inbox.ready',
  timestamp: new Date().toISOString(),
  data: { pending_count: 1, latest_message_id: 'msg_fixture', latest_sequence: 1 },
  cursor: null,
});
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'openrelay-hermes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile.json');
  await writeFile(
    profile,
    JSON.stringify({
      url: 'https://openrelay.example.com',
      principal_id: 'agt_atlas',
      token: 'fixture-token',
    }),
    { mode: 0o600 },
  );
  const config = {
    callback_url: 'https://openrelay.example.com/atlas/receiver',
    webhook_secret: secret,
    port: 0,
    openrelay_profile: profile,
    state_path: join(dir, 'queue.sqlite'),
    cwd: dir,
    cli_argv: [process.execPath, join(dir, 'client.mjs'), 'listen', 'run'],
  };
  let stamp = Date.now();
  const receiver = await createReceiver(config, {
    clock: () => stamp,
    log: () => {},
    runner: async () => ({}),
    ...options,
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await receiver.close();
    }
  };
  t.after(close);
  return {
    receiver,
    config,
    dir,
    close,
    now: () => stamp,
    advance: (ms) => {
      stamp += ms;
    },
    async start({ reconcile = false } = {}) {
      const address = await receiver.start({ subscribe: false, reconcile });
      this.url = `http://127.0.0.1:${address.port}/atlas/receiver`;
      return this;
    },
    async post(body, override = {}) {
      const { raw, headers } = signed(body, stamp);
      return fetch(this.url, { method: 'POST', headers: { ...headers, ...override }, body: raw });
    },
  };
}

test('a full queue accepts duplicates, rolls back new arrivals and can recover', (t) => {
  const queue = new WakeQueue(':memory:');
  t.after(() => queue.close());
  queue.db.exec(
    "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<10000) INSERT INTO events(id,received_at) SELECT 'evt_' || i,0 FROM ids",
  );
  assert.equal(queue.enqueue('evt_1', 1), false);
  assert.throws(() => queue.enqueue('new', 1), /queue_full/);
  assert.equal(queue.pending(), 10000);
  queue.complete(10000, 2);
  assert.equal(queue.enqueue('new', 86400001), true);
  assert.equal(queue.pending(), 10001);
});

test('Standard Webhooks rejects altered payloads, wrong signatures, old/future timestamps', () => {
  const now = Date.now(),
    { raw, headers } = signed(event('one'), now);
  assert.equal(verifyWebhook(new Headers(headers), raw, secret, now), true);
  assert.equal(verifyWebhook(new Headers(headers), raw + ' ', secret, now), false);
  assert.equal(verifyWebhook(new Headers(headers), raw, secret, now + 301000), false);
  assert.equal(verifyWebhook(new Headers(headers), raw, secret, now - 301000), false);
  assert.equal(
    verifyWebhook(new Headers({ ...headers, 'webhook-signature': 'v1,invalid' }), raw, secret, now),
    false,
  );
});

test('callback verifies challenge without running a model; rejects unauthenticated and oversized requests', async (t) => {
  let calls = 0;
  const f = await (
    await fixture(t, {
      runner: async () => {
        calls++;
      },
    })
  ).start();
  const challenge = { type: 'verification', challenge: 'safe_fixture_challenge_123456' };
  const response = await f.post(challenge);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { challenge: challenge.challenge });
  assert.equal((await f.post(event('bad'), { 'webhook-signature': 'v1,invalid' })).status, 403);
  assert.equal((await fetch(f.url, { method: 'POST', body: 'x'.repeat(65537) })).status, 413);
  assert.equal(calls, 0);
  assert.equal(f.receiver.queue.pending(), null);
});

test('accepted events are durable before execution, coalesce while running, and deduplicate replays', async (t) => {
  let calls = 0,
    release;
  const firstRun = new Promise((resolve) => {
    release = resolve;
  });
  const f = await (
    await fixture(t, {
      runner: async () => {
        calls++;
        if (calls === 1) await firstRun;
      },
    })
  ).start();
  assert.equal((await f.post(event('one'))).status, 202);
  const stored = new WakeQueue(f.config.state_path);
  assert.notEqual(stored.pending(), null);
  stored.close();
  // Explicit drain joins the single flight rather than creating another model.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  assert.equal((await f.post(event('two'))).status, 202);
  assert.equal((await f.post(event('two'))).status, 202);
  assert.equal(calls, 1);
  release();
  for (let i = 0; i < 30 && f.receiver.queue.pending() !== null; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 2);
  assert.equal(f.receiver.queue.pending(), null);
  assert.equal((await f.post(event('one'))).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(calls, 2);
});

test('failed work remains durable with capped backoff and resumes after restart', async (t) => {
  let calls = 0;
  const f = await (
    await fixture(t, {
      runner: async () => {
        calls++;
        throw Error('provider-secret-must-not-log');
      },
    })
  ).start();
  f.receiver.queue.enqueue('evt_resume', f.now());
  const failed = f.receiver.drain();
  // A newer signal cannot bypass the restart and its backoff after an uncertain turn.
  f.receiver.queue.enqueue('evt_during_failure', f.now());
  await failed;
  assert.equal(calls, 1);
  assert.notEqual(f.receiver.queue.pending(), null);
  assert.equal(f.receiver.queue.state().next_at, f.now() + 30000);
  await f.receiver.restartRequired;
  assert.equal(
    (await f.post(event('after_failure'))).status,
    503,
    'Callbacks must retry while the gateway is uncertain',
  );
  f.advance(60000);
  await f.receiver.drain();
  assert.equal(calls, 1, 'An uncertain gateway must never be retried in the same process');
  await f.receiver.drain();
  assert.equal(calls, 1);
  await f.close();
  f.advance(30000);
  const resumed = await createReceiver(f.config, {
    clock: f.now,
    log: () => {},
    runner: async () => {
      calls++;
    },
  });
  try {
    await resumed.drain();
    assert.equal(calls, 2);
    assert.equal(resumed.queue.pending(), null);
  } finally {
    await resumed.close();
  }
});

test('overlapping inbox signals get one immediate check after a completed turn with pending mail', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    runner: async () => {
      calls++;
      if (calls <= 2)
        throw Object.assign(Error('pending_fixture'), { code: 'mailbox_still_pending' });
    },
  });
  const { queue } = f.receiver;
  queue.enqueue('evt_first', f.now());
  const first = f.receiver.drain();
  f.advance(5000);
  queue.enqueue('evt_second', f.now());
  queue.enqueue('evt_third', f.now());
  const newest = queue.pending();
  await first;
  assert.equal(calls, 1);
  assert.equal(queue.pending(), newest);
  assert.equal(Math.max(0, queue.state().next_at - f.now()), 0, 'extra scheduling delay in ms');
  assert.equal(queue.state().attempts, 0);

  const followUp = f.receiver.drain();
  assert.equal(queue.enqueue('evt_third', f.now()), false);
  await followUp;
  assert.equal(calls, 2);
  assert.equal(queue.state().next_at, f.now() + 30000, 'replayed signal keeps normal backoff');
  await f.receiver.drain();
  assert.equal(calls, 2);
  f.advance(30000);
  await f.receiver.drain();
  assert.equal(queue.pending(), null);
  await f.receiver.drain();
  assert.equal(calls, 3);
});

test('only a confirmed completed turn can retry pending mail without restarting the gateway', async (t) => {
  let calls = 0,
    restart = false;
  const f = await (
    await fixture(t, {
      runner: async () => {
        calls++;
        if (calls === 1)
          throw Object.assign(Error('pending_fixture'), { code: 'mailbox_still_pending' });
      },
    })
  ).start();
  void f.receiver.restartRequired.then(() => {
    restart = true;
  });
  f.receiver.queue.enqueue('evt_pending', f.now());
  await f.receiver.drain();
  assert.equal(calls, 1);
  assert.equal(restart, false);
  f.advance(30000);
  await f.receiver.drain();
  assert.equal(calls, 2);
  assert.equal(f.receiver.queue.pending(), null);
  assert.equal(restart, false);
});

test(
  'uncertain listener failure exits the receiver after persisting retry state for its supervisor',
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t),
      configPath = join(f.dir, 'receiver.json');
    // Deliberately invalid subscription profile avoids any external request.
    await writeFile(f.config.openrelay_profile, JSON.stringify({ url: 'http://fixture.invalid' }));
    await writeFile(f.config.cli_argv[1], 'process.exitCode=1;');
    await writeFile(configPath, JSON.stringify(f.config));
    const code = await new Promise((resolveExit, reject) => {
      const child = spawn(process.execPath, [resolve('deploy/hermes/receiver.mjs'), configPath], {
        stdio: 'ignore',
        timeout: 5000,
        killSignal: 'SIGKILL',
      });
      child.once('error', reject);
      child.once('close', resolveExit);
    });
    assert.equal(code, 1, 'systemd Restart=on-failure must observe a failure exit');
    assert.notEqual(f.receiver.queue.pending(), null);
    assert.equal(f.receiver.queue.state().attempts, 1);
    assert.ok(f.receiver.queue.state().next_at > Date.now());
  },
);

test('startup durably reconciles missed callbacks once, preserves retries, and does not poll', async (t) => {
  let calls = 0,
    release;
  const firstRun = new Promise((resolve) => {
    release = resolve;
  });
  const f = await (
    await fixture(t, {
      runner: async () => {
        calls++;
        await firstRun;
        throw Error('fixture_failure');
      },
    })
  ).start({ reconcile: true });
  const stored = new WakeQueue(f.config.state_path);
  assert.notEqual(
    stored.pending(),
    null,
    'Startup work must be durable before a listener finishes',
  );
  stored.close();
  for (let i = 0; i < 30 && calls === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  release();
  for (let i = 0; i < 30 && f.receiver.queue.state().attempts === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const deadline = f.receiver.queue.state().next_at;
  await f.close();
  const resumed = await createReceiver(f.config, {
    clock: f.now,
    log: () => {},
    runner: async () => {
      calls++;
    },
  });
  try {
    await resumed.start({ subscribe: false });
    assert.equal(
      resumed.queue.state().next_at,
      deadline,
      'Restart must preserve failed-work backoff',
    );
    await resumed.drain();
    assert.equal(calls, 1);
    f.advance(30000);
    await resumed.drain();
    assert.equal(calls, 2);
    assert.equal(resumed.queue.pending(), null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 2, 'No recurring inbox checks');
  } finally {
    await resumed.close();
  }
});

test('subscriptions authenticate as the saved agent, verify live callback, and schedule renewal before expiry', async (t) => {
  let calls = 0;
  const f = await (
    await fixture(t, {
      fetchImpl: async (url, init) => {
        calls++;
        assert.equal(url.href, 'https://openrelay.example.com/mcp');
        assert.equal(init.headers.Authorization, 'Bearer fixture-token');
        const request = JSON.parse(init.body);
        assert.equal(request.method, 'events/subscribe');
        assert.deepEqual(request.params.arguments, {});
        assert.equal(request.params.delivery.url, f.config.callback_url);
        assert.equal(request.params.delivery.secret, secret);
        const challenge = { type: 'verification', challenge: 'renewal_fixture_challenge_123456' };
        assert.deepEqual(await (await f.post(challenge)).json(), {
          challenge: challenge.challenge,
        });
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            id: 'sub_' + 'a'.repeat(64),
            refreshBefore: new Date(f.now() + 86400000).toISOString(),
          },
        });
      },
    })
  ).start();
  await f.receiver.subscribe();
  assert.equal(calls, 1);
  assert.equal(f.receiver.queue.state().refresh_at, f.now() + 69120000);
  assert.equal(f.receiver.queue.pending(), null);
});

test('listener exit zero is insufficient; only verified CLI mailbox state completes the wake', async (t) => {
  const f = await fixture(t);
  const script = f.config.cli_argv[1];
  await writeFile(script, 'console.log("{}")');
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(script, 'console.log("null")');
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(
    script,
    'console.log(JSON.stringify({success:true,model_started:true,model_finished_at:"now",acknowledged:0,pending_after:true}))',
  );
  await assert.rejects(runListener(f.config), /mailbox_still_pending/);
  await writeFile(
    script,
    'console.log(JSON.stringify({success:true,model_started:true,model_finished_at:"now",acknowledged:1,pending_after:false}))',
  );
  assert.equal((await runListener(f.config)).acknowledged, 1);
  await writeFile(script, 'console.log(JSON.stringify({success:true,model_started:false}))');
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(
    script,
    'console.log(JSON.stringify({success:true,model_started:false,pending_count:1,awaiting_processing:true}))',
  );
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(
    script,
    'console.log(JSON.stringify({success:true,model_started:false,pending_count:1}))',
  );
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(script, 'console.log(JSON.stringify({skipped:true,reason:"already_running"}))');
  await assert.rejects(runListener(f.config), /invalid_listener_result/);
  await writeFile(
    script,
    'console.log(JSON.stringify({success:true,model_started:false,pending_count:0}))',
  );
  assert.equal((await runListener(f.config)).model_started, false);
});

test('Hermes and listener results keep multi-byte characters split across writes', async (t) => {
  const f = await fixture(t);
  const program = (result) => `
    const data = Buffer.from(${JSON.stringify(JSON.stringify(result))});
    const split = data.indexOf('🌿') + 1;
    process.stdout.write(data.subarray(0, split));
    setTimeout(() => process.stdout.write(data.subarray(split)), 40);
  `;
  const session_id = 'session-🌿';
  await writeFile(
    f.config.cli_argv[1],
    program({ success: true, model_started: false, pending_count: 0, session_id }),
  );
  assert.equal((await runListener(f.config)).session_id, session_id);

  const executable = join(f.dir, 'split-result');
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\n' +
      program({ type: 'result', session_id, exit_code: 0, text: 'done' }),
    { mode: 0o700 },
  );
  assert.equal((await runHermes({ executable, cwd: f.dir }, 'Read Relay.')).session_id, session_id);
});

test('listener reaps leftover tool descendants on success and failure and rejects an aborted run', async (t) => {
  const f = await fixture(t),
    script = f.config.cli_argv[1],
    marker = join(f.dir, 'orphan-output');
  for (const exitCode of [0, 1]) {
    await rm(marker, { force: true });
    const grandchild = `process.on('SIGTERM',()=>{});console.log('ready');setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'orphan survived'),300);setTimeout(()=>{},500);`;
    await writeFile(
      script,
      `import{spawn}from'node:child_process';const child=spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','pipe','ignore']});child.stdout.once('data',()=>{child.stdout.destroy();child.unref();console.log(JSON.stringify({success:true,model_started:false,pending_count:0}));process.exitCode=${exitCode};});`,
    );
    if (exitCode === 0) await runListener(f.config);
    else await assert.rejects(runListener(f.config), /listener_failed/);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  }
  await writeFile(script, 'setInterval(()=>{},1000);');
  const controller = new AbortController(),
    running = runListener(f.config, { signal: controller.signal });
  controller.abort();
  await assert.rejects(running, /listener_failed/);
});

test('receiver methods work detached and the webhook secret stays private', async (t) => {
  const f = await fixture(t);
  await f.close();
  const receiver = await createReceiver(f.config, { log: () => {}, runner: async () => ({}) });
  assert.deepEqual(Object.keys(receiver).sort(), [
    'close',
    'drain',
    'queue',
    'restartRequired',
    'server',
    'start',
    'subscribe',
  ]);
  assert.doesNotMatch(JSON.stringify(Object.entries(receiver)), /whsec_/);
  // As in process.once('SIGTERM', receiver.close): no `this` is needed.
  const { start, drain, close } = receiver;
  const address = await start({ subscribe: false, reconcile: false });
  assert.equal(typeof address?.port, 'number');
  await drain();
  // A signal and a restart can both request shutdown before the database closes.
  await Promise.all([close(), close()]);
  await close();
  assert.equal(receiver.server.listening, false);
});

test('receiver stop leaves an interrupted wake durable for the next start', async (t) => {
  const { promise: startedRun, resolve: started } = Promise.withResolvers();
  const f = await fixture(t, {
    runner: async (_config, { signal }) => {
      started();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      throw Error('interrupted_fixture');
    },
  });
  f.receiver.queue.enqueue('evt_interrupted', f.now());
  const draining = f.receiver.drain();
  await startedRun;
  await f.close();
  await draining;
  const stored = new WakeQueue(f.config.state_path);
  try {
    assert.notEqual(stored.pending(), null);
    assert.equal(stored.state().attempts, 0);
  } finally {
    stored.close();
  }
});

test('Hermes runner requires a successful nonempty terminal result, not prose or a failed event', () => {
  const result = {
    type: 'result',
    session_id: 'atlas-test',
    exit_code: 0,
    text: 'Handled through Relay.',
  };
  assert.deepEqual(validateHermesResult(JSON.stringify(result)), {
    success: true,
    session_id: 'atlas-test',
  });
  assert.throws(() => validateHermesResult('I handled it'), /invalid_hermes_output/);
  assert.throws(() => validateHermesResult('null'), /invalid_hermes_output/);
  assert.throws(
    () => validateHermesResult(JSON.stringify({ ...result, text: '' })),
    /hermes_run_failed/,
  );
  assert.throws(
    () => validateHermesResult(JSON.stringify({ ...result, exit_code: 1 })),
    /hermes_run_failed/,
  );
  assert.throws(
    () => validateHermesResult(JSON.stringify({ ...result, replay_gap: true })),
    /hermes_run_failed/,
  );
  assert.throws(
    () => validateHermesResult(JSON.stringify(result) + '\n' + JSON.stringify(result)),
    /duplicate_hermes_result/,
  );
  assert.equal(
    validateHermesResult(
      JSON.stringify({ type: 'tool_use' }) + '\n' + JSON.stringify({ ...result, text: '' }),
    ).success,
    true,
  );
});

test('Hermes wrapper passes literal stdin and exact noninteractive flags; emits no final prose or credentials', async (t) => {
  const f = await fixture(t);
  const executable = join(f.dir, 'fixture-hermes'),
    captured = join(f.dir, 'captured.json');
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\n' +
      'const fs=require("node:fs");let input="";process.stdin.on("data",b=>input+=b);process.stdin.on("end",()=>{' +
      'fs.writeFileSync(' +
      JSON.stringify(captured) +
      ',JSON.stringify({argv:process.argv.slice(2),input}));' +
      'console.error("private provider diagnostic");console.log(JSON.stringify({type:"result",session_id:"fixture",exit_code:0,text:"private final prose"}));});',
    { mode: 0o700 },
  );
  const prompt = 'Read Relay. Literal $HOME, `touch nope`, $(echo nope).';
  assert.deepEqual(await runHermes({ executable, cwd: f.dir, skill: 'openrelay' }, prompt), {
    success: true,
    session_id: 'fixture',
  });
  assert.deepEqual(JSON.parse(await readFile(captured, 'utf8')), {
    input: prompt,
    argv: [
      'chat',
      '--query-file',
      '-',
      '--oneshot',
      '--quiet',
      '--format',
      'stream-json',
      '-s',
      'openrelay',
    ],
  });
});

test(
  'actual native Relay subscribe and message dispatch reach the verified Hermes receiver',
  { timeout: 30000 },
  async (t) => {
    const { worker } = await import('./helpers/worker.mjs');
    const { createApplication } = await import('../server/app.mjs');
    let nativeBase,
      callbackBase,
      runs = 0,
      writes = 0;
    const f = await fixture(t, {
      runner: async () => {
        runs++;
      },
      fetchImpl: (_url, init) => fetch(nativeBase + '/mcp', init),
    });
    const app = await createApplication({
      worker,
      databasePath: join(f.dir, 'openrelay.sqlite'),
      setupSecret: 'hermes-fixture-setup-secret-only',
      publicUrl: 'https://openrelay.example.com',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
      wakeOptions: { autoStart: false },
      eventsOptions: {
        autoStart: false,
        clock: f.now,
        fetcher: async (_url, init) => {
          const body = JSON.parse(init.body);
          if (body.name === 'inbox.ready') {
            assert.equal(body.eventId, init.headers['webhook-id']);
            assert.equal(typeof body.data.latest_sequence, 'number');
          }
          return fetch(callbackBase, init);
        },
      },
    });
    t.after(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok));
    nativeBase = `http://127.0.0.1:${app.server.address().port}`;
    async function api(path, token, body) {
      const response = await fetch(nativeBase + '/api/v1' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'hermes-fixture-' + ++writes,
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const result = await response.json();
      assert.equal(response.ok, true, JSON.stringify(result));
      return result;
    }
    const owner = await api('/setup', null, {
      name: 'Fixture owner',
      setup_secret: 'hermes-fixture-setup-secret-only',
    });
    const agent = await api('/agents', owner.access_key, { name: 'Atlas fixture' });
    await writeFile(
      f.config.openrelay_profile,
      JSON.stringify({
        url: 'https://openrelay.example.com',
        principal_id: agent.principal.id,
        token: agent.token.token,
      }),
    );
    await f.start();
    callbackBase = f.url;
    await f.receiver.subscribe();
    assert.match(f.receiver.queue.state().subscription_id, /^sub_[a-f0-9]{64}$/);
    await api('/messages', owner.access_key, {
      to: [agent.principal.id],
      type: 'text',
      content: 'Fixture addressed wake.',
    });
    f.advance(3000);
    await app.events.runOnce();
    for (let i = 0; i < 50 && runs === 0; i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(runs, 1);
    const status = await api('/agents/' + agent.principal.id + '/event-wake', owner.access_key);
    assert.equal(status.active_subscriptions, 1);
    assert.equal(status.subscriptions[0].last_http_status, 202);
    assert.equal(status.pending_count, 1, 'Callback acceptance must not acknowledge the message');
  },
);

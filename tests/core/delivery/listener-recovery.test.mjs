// How the listener recovers from crashes, closed terminals, missing runtimes and its own turns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cliEnv, serveCli } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { NativePeer } from '../../../scripts/listener/native-peer.mjs';
import { takeLock } from '../../../scripts/shared/private-state.mjs';

const cli = resolve('cli/openrelay.mjs');

async function until(check, label) {
  const end = Date.now() + 30000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + label);
    await delay(25);
  }
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
/** A process listener. The default live fixture refuses probes to exercise retries. */
async function listener(t, stream = 'ready') {
  const root = await tempDirectory(t, 'openrelay-listener-');
  const profile = join(root, 'p.json'),
    state = profile + '.automation';
  let probes = 0,
    streams = 0;
  const url = await serveCli(t, (request, response) => {
    if (request.url.startsWith('/api/v1/receiver/events')) {
      streams++;
      if (stream === 'unsupported') return response.writeHead(404).end('{}');
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(stream === 'silent' ? ': connected\n\n' : 'event: ready\ndata: {}\n\n');
      return;
    }
    if (request.url.startsWith('/api/v1/probe')) {
      probes++;
      if (stream !== 'ready') {
        const idle = { agent: { id: 'agt_fixture' }, membership_cursor: '0', pending: false };
        return response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(idle));
      }
    }
    response.writeHead(400, { 'Content-Type': 'application/json' }).end('{}');
  });
  await mkdir(state, { mode: 0o700 });
  const runner = join(state, 'runner.json');
  await writeFile(
    runner,
    JSON.stringify({ argv: [process.execPath], cwd: root, timeout_seconds: 10 }),
  );
  await writeFile(
    join(state, 'listener.json'),
    JSON.stringify({ manager: 'process', system: false, every_seconds: 1800, runner_file: runner }),
  );
  await writeFile(profile, JSON.stringify({ url, principal_id: 'agt_fixture', token: 'fixture' }), {
    mode: 0o600,
  });
  const env = { ...cliEnv(root), OPENRELAY_CONFIG: profile };
  const start = (action) => {
    const child = spawn(process.execPath, [cli, 'listen', action], { env, stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    return child;
  };
  return { state, env, start, probes: () => probes, streams: () => streams };
}

test('a lock left by an ended or unfinished process is replaced; a held lock is not', async (t) => {
  const path = join(await tempDirectory(t, 'openrelay-lock-'), 'lock.json');
  const ended = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
  await once(ended, 'close');
  for (const left of [
    '',
    JSON.stringify({ pid: ended.pid }),
    // A restarted container can give this process the PID its predecessor saved.
    JSON.stringify({ pid: process.pid }),
  ]) {
    await writeFile(path, left);
    const release = await takeLock(path);
    assert.ok(release, left);
    assert.equal(await takeLock(path), null);
    await release();
    assert.deepEqual(await readdir(join(path, '..')), []);
  }
  await writeFile(path, JSON.stringify({ pid: process.ppid }));
  assert.equal(await takeLock(path), null);
});

test('processes that contend for one lock never hold it together or fail', async (t) => {
  const root = await tempDirectory(t, 'openrelay-lock-'),
    path = join(root, 'lock.json');
  await writeFile(path, '');
  const script = `import { mkdir, rmdir } from 'node:fs/promises';
import { takeLock } from ${JSON.stringify(resolve('scripts/shared/private-state.mjs'))};
for (let held = 0; held < 40;) {
  const release = await takeLock(${JSON.stringify(path)});
  if (!release) { await new Promise((done) => setTimeout(done, 1)); continue; }
  await mkdir(${JSON.stringify(join(root, 'inside'))});
  await rmdir(${JSON.stringify(join(root, 'inside'))});
  await release();
  held++;
}`;
  await Promise.all(
    [1, 2, 3, 4].map(() =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]),
    ),
  );
  assert.deepEqual(await readdir(root), []);
});

for (const stream of ['unsupported', 'silent'])
  test(
    'an independent process listener checks on startup when the wake stream is ' + stream,
    async (t) => {
      const f = await listener(t, stream);
      const watch = f.start('watch');
      await t.waitFor(
        async () => {
          const status = await automation(['status'], { cli, env: f.env });
          assert.equal(status.interval_seconds, 1800);
          assert.equal(status.last_check?.success, true);
        },
        { timeout: 10000 },
      );
      assert.equal(f.streams(), 1);
      assert.equal(f.probes(), 1);
      watch.kill('SIGTERM');
      assert.deepEqual(await once(watch, 'close'), [0, null]);
    },
  );

test('the watch survives failed checks and retries them with backoff', async (t) => {
  const f = await listener(t);
  const watch = f.start('watch');
  await until(() => f.probes() >= 2, 'a retried check');
  assert.equal(watch.exitCode, null);
  assert.equal(f.streams(), 1, 'The watch keeps its first stream');
  watch.kill('SIGTERM');
  assert.deepEqual(await once(watch, 'close'), [0, null]);
});

test('stopping a listener discards buffered hints in the same network chunk', async () => {
  const stop = new AbortController();
  let wakes = 0;
  const stream = startEventStream({
    identity: { url: 'https://relay.example.test', token: 'fixture' },
    signal: stop.signal,
    env: {},
    onWork: () => {
      wakes++;
      stop.abort();
    },
    fetchImpl: async () =>
      new Response('event: ready\n\nevent: inbox\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  });
  await settle();
  await stream.close();
  assert.equal(wakes, 1);
});

test('a flapping wake stream backs off, respects capacity and recovers after a heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const issues = [],
    wakes = t.mock.fn(),
    headers = { 'Content-Type': 'text/event-stream' };
  let attempts = 0;
  const stream = startEventStream({
    identity: { url: 'https://relay.example.test', token: 'fixture' },
    signal: t.signal,
    env: {},
    onWork: wakes,
    onIssue: async (issue) => {
      issues.push(issue?.code ?? null);
    },
    fetchImpl: async () => {
      attempts++;
      if (attempts <= 3) return new Response('event: ready\n\n', { headers });
      if (attempts === 4)
        return new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
      if (attempts === 5) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('event: ready\n\nevent: heartbeat\n\nevent: inbox\n\n'));
          },
          pull(controller) {
            controller.error(new Error('Connection interrupted'));
          },
        });
        return new Response(body, { headers });
      }
      return new Response('event: unauthorized\n\n', { headers });
    },
  });
  t.after(() => stream.close());
  await settle();
  for (const [index, wait] of [1000, 2000, 4000, 30000, 1000].entries()) {
    t.mock.timers.tick(wait - 1);
    await settle();
    assert.equal(attempts, index + 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(attempts, index + 2);
  }
  assert.equal(wakes.mock.callCount(), 5);
  assert.deepEqual(issues, [null, 'receiver_stream_degraded', null, 'receiver_stream_disabled']);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(attempts, 6);
});

test(
  'closing the terminal stops a foreground listener and its watch',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await listener(t);
    const supervisor = f.start('foreground');
    await until(() => f.streams() === 1, 'the watch');
    const { pid } = JSON.parse(await readFile(join(f.state, 'realtime-lock.json'), 'utf8'));
    supervisor.kill('SIGHUP');
    assert.deepEqual(await once(supervisor, 'close'), [0, null]);
    assert.equal(alive(pid), false);
  },
);

test('a missing control socket cannot confirm stop or remove while the supervisor holds its lock', async (t) => {
  const f = await listener(t);
  const lock = join(f.state, 'supervisor-lock.json');
  const release = await takeLock(lock);
  assert.ok(release);
  t.after(release);
  const context = { cli, env: f.env };
  for (const action of ['stop', 'remove']) {
    await assert.rejects(
      automation([action], context),
      /Could not reach the active listener supervisor/,
    );
    assert.equal((await automation(['status'], context)).installed, true);
    assert.equal(JSON.parse(await readFile(lock, 'utf8')).pid, process.pid);
  }
  await release();
  assert.deepEqual(await automation(['remove'], context), { removed: true });
});

test('a successful stop waits until the foreground supervisor has released its lock', async (t) => {
  const f = await listener(t);
  const supervisor = f.start('foreground');
  const exit = once(supervisor, 'close');
  await until(() => f.streams() === 1, 'the watch');
  assert.equal((await automation(['stop'], { cli, env: f.env })).stopped, true);
  await assert.rejects(readFile(join(f.state, 'supervisor-lock.json')), { code: 'ENOENT' });
  assert.deepEqual(await exit, [0, null]);
});

test('a listener does not restart itself from its own turn', async (t) => {
  const f = await listener(t);
  const env = { ...f.env, OPENRELAY_LISTENER_TURN: f.env.OPENRELAY_CONFIG };
  await assert.rejects(automation(['restart'], { cli, env }), /running the current turn/);
});

for (const [host, message] of [
  ['claude', /disconnected/],
  ['codex', /disconnected/],
  ['hermes', /failed/],
  ['opencode', /failed/],
  ['openclaw', /failed/],
])
  test(`a missing ${host} executable leaves the message queued for a repaired host`, async (t) => {
    const root = await tempDirectory(t, 'openrelay-host-');
    const checkpoint = { phase: 'queued', save: async (patch) => Object.assign(checkpoint, patch) };
    const engine = new NativeRuntime({
      runner: {
        mode: 'native',
        argv: [join(root, 'missing')],
        cwd: root,
        timeout_seconds: 10,
        result_protocol: host,
      },
      root,
      identity: { url: 'https://instance.test', principal_id: 'agt_host', token: 'fixture' },
    });
    const turn = engine.run({
      message: { id: 'msg_one', thread_id: 'thr_one' },
      thread: { id: 'thr_one' },
      checkpoint,
    });
    await assert.rejects(turn, message);
    await engine.close();
    assert.equal(checkpoint.phase, 'queued');
    if (host === 'claude') assert.deepEqual(await readdir(join(root, 'sessions')), []);
  });

test('a legacy Hermes runtime without ACP passes the unified prompt, returns replies, and handles tool-only turns', async (t) => {
  const root = await tempDirectory(t, 'openrelay-hermes-native-');
  const script = join(root, 'fake-hermes');
  const seen = join(root, 'seen.json');
  await writeFile(
    script,
    `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'acp') process.exit(2);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
  const mode = process.env.FAKE_HERMES_MODE || 'reply';
  if (mode === 'tool') {
    console.log(JSON.stringify({ type: 'tool_use', name: 'shell' }));
    console.log(JSON.stringify({ type: 'result', exit_code: 0, session_id: 'hs_2', text: '' }));
  } else if (mode === 'fail') {
    console.log(JSON.stringify({ type: 'result', exit_code: 1, session_id: 'hs_3', error: 'boom' }));
  } else {
    console.log(JSON.stringify({ type: 'result', exit_code: 0, session_id: 'hs_1', text: '  All set!  ' }));
  }
});
`,
    { mode: 0o700 },
  );
  const runTurn = async (mode) => {
    const checkpoint = { phase: 'queued', save: async (patch) => Object.assign(checkpoint, patch) };
    const engine = new NativeRuntime({
      runner: {
        mode: 'native',
        argv: [script],
        cwd: root,
        timeout_seconds: 10,
        result_protocol: 'hermes',
      },
      root,
      env: { ...process.env, FAKE_HERMES_MODE: mode },
      identity: { url: 'https://instance.test', principal_id: 'agt_hermes', token: 'fixture' },
    });
    try {
      return await engine.run({
        message: { id: 'msg_42', thread_id: 'thr_team', content: 'Check status' },
        thread: { id: 'thr_team', kind: 'channel' },
        checkpoint,
      });
    } finally {
      await engine.close();
    }
  };
  assert.equal(await runTurn('reply'), 'All set!');
  const recorded = JSON.parse(await readFile(seen, 'utf8'));
  assert.deepEqual(recorded.argv, [
    'chat',
    '--query-file',
    '-',
    '--oneshot',
    '--quiet',
    '--format',
    'stream-json',
    '-s',
    'openrelay',
  ]);
  assert.match(recorded.stdin, /--profile agt_hermes/);
  assert.match(recorded.stdin, /openrelay react msg_42/);
  assert.match(recorded.stdin, /openrelay working/);
  assert.equal(await runTurn('tool'), '[openrelay:no-reply]');
  await assert.rejects(runTurn('fail'), /did not complete/);
});

test('a Codex host that refuses to initialize is closed', async (t) => {
  const root = await tempDirectory(t, 'openrelay-host-');
  let closed = 0;
  const peer = {
    listeners: new Set(),
    request: async () => {
      throw Error('refused');
    },
    close: async () => {
      closed++;
    },
  };
  const engine = new NativeRuntime({
    runner: {
      mode: 'native',
      argv: ['/native/codex'],
      cwd: root,
      timeout_seconds: 10,
      result_protocol: 'codex',
    },
    root,
    identity: { url: 'https://instance.test', principal_id: 'agt_host', token: 'fixture' },
    spawnPeer: () => /** @type {any} */ (peer),
  });
  const message = { id: 'msg_one', thread_id: 'thr_one' };
  await assert.rejects(engine.run({ message, thread: {} }), /refused/);
  assert.equal(closed, 1);
});

test('a watch cannot run a changed identity, key or recipe through its original native peer', async (t) => {
  const f = await listener(t);
  const profile = JSON.parse(await readFile(f.env.OPENRELAY_CONFIG, 'utf8'));
  const runner = JSON.parse(await readFile(join(f.state, 'runner.json'), 'utf8'));
  for (const patch of [
    { principal_id: 'agt_other' },
    { token: 'rotated' },
    { url: 'https://different.example' },
    {},
  ]) {
    const nativeEngine = new NativeRuntime({
      root: f.state,
      identity: { ...profile, ...patch },
      runner: Object.keys(patch).length ? runner : { ...runner, cwd: f.state },
    });
    await assert.rejects(
      automation(['run'], { cli, env: f.env, nativeEngine }),
      /Restart the listener/,
    );
  }
  assert.equal(f.probes(), 0);
});

test('non-object JSON peer lines do not crash the receiver or consume a pending response', async (t) => {
  const cwd = await tempDirectory(t, 'openrelay-peer-');
  const script = `process.stdin.once('data', chunk => {
    console.log('null');
    console.log('[]');
    console.log(JSON.stringify({id: JSON.parse(chunk).id, result: 'correlated'}));
  });`;
  const peer = new NativePeer([process.execPath, '-e', script], { cwd, env: {}, timeout: 5000 });
  t.after(() => peer.close());
  assert.equal(await peer.request('sample', {}), 'correlated');
});

test('a simultaneous stale lock check cannot move a new owner out of the way', async (t) => {
  const root = await tempDirectory(t, 'openrelay-reclaim-');
  const path = join(root, 'check.json');
  // A paused contender has claimed the right to recheck and remove this stale record.
  await writeFile(path, 'null');
  const finish = await takeLock(path + '.reclaim');
  assert.ok(finish);
  assert.equal(await takeLock(path), null);
  assert.equal(await readFile(path, 'utf8'), 'null');
  await finish();
  const release = await takeLock(path);
  assert.ok(release);
  await release();
  const next = await takeLock(path);
  assert.ok(next);
  await release();
  assert.equal(await takeLock(path), null);
  await next();
  assert.deepEqual(await readdir(root), []);
});

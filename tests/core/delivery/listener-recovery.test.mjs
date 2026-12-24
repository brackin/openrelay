// How the listener recovers from crashes, closed terminals, missing runtimes and its own turns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cliEnv, serveCli } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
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
/** An installed process listener whose instance refuses every probe but keeps a live stream. */
async function listener(t) {
  const root = await tempDirectory(t, 'openrelay-listener-');
  const profile = join(root, 'p.json'),
    state = profile + '.automation';
  let probes = 0,
    streams = 0;
  const url = await serveCli(t, (request, response) => {
    if (request.url.startsWith('/api/v1/receiver/events')) {
      streams++;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('event: ready\ndata: {}\n\n');
      return;
    }
    if (request.url.startsWith('/api/v1/probe')) probes++;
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

test('the watch survives failed checks and retries them with backoff', async (t) => {
  const f = await listener(t);
  const watch = f.start('watch');
  await until(() => f.probes() >= 2, 'a retried check');
  assert.equal(watch.exitCode, null);
  assert.equal(f.streams(), 1, 'The watch keeps its first stream');
  watch.kill('SIGTERM');
  assert.deepEqual(await once(watch, 'close'), [0, null]);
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

test('a listener does not restart itself from its own turn', async (t) => {
  const f = await listener(t);
  const env = { ...f.env, OPENRELAY_LISTENER_TURN: f.env.OPENRELAY_CONFIG };
  await assert.rejects(automation(['restart'], { cli, env }), /running the current turn/);
});

for (const [host, message] of [
  ['claude', /disconnected/],
  ['codex', /disconnected/],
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

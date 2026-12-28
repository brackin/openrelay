import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, basename } from 'node:path';
import { readdir, rename, stat, symlink } from 'node:fs/promises';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { installNativeHost } from '../../helpers/native-host.mjs';
import { NativePeer } from '../../../scripts/listener/native-peer.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { isolatedWorkspace } from '../../../scripts/listener/recipes.mjs';
import { workspaceTurn } from '../../../scripts/shared/private-state.mjs';

async function fixture(t) {
  const root = await tempDirectory(t, 'relay-isolated-');
  const cli = join(root, 'host');
  await installNativeHost(cli);
  const identity = { url: 'https://fixture.example', principal_id: 'agt_one', token: 'fixture' };
  const env = { HOME: root, TRACE_FILE: join(root, 'events'), HOST: 'hermes' };
  const cwd = await isolatedWorkspace(env, identity);
  const runner = {
    mode: 'native',
    argv: [cli],
    result_protocol: 'hermes',
    cwd,
    timeout_seconds: 10,
    isolated_workspace: true,
  };
  const workers = [],
    started = [],
    requests = [];
  const waiting = Promise.withResolvers();
  const engine = new NativeRuntime({
    root,
    env,
    identity,
    runner,
    spawnPeer(argv, options) {
      const peer = new NativePeer(argv, options);
      workers.push({ peer, cwd: options.cwd });
      const send = peer.send.bind(peer);
      peer.send = (packet) => {
        requests.push(packet);
        send(packet);
      };
      peer.listeners.add(({ params }) => {
        if (params?.update?.content?.text === 'Partial answer') waiting.resolve();
      });
      return peer;
    },
  });
  t.after(() => engine.close());
  function run(id, thread = id, signal) {
    return engine.run({
      message: { id: 'msg_' + id, thread_id: thread },
      thread: { id: thread },
      checkpoint: { phase: 'queued' },
      signal,
      onHostStart: () => started.push(id),
    });
  }
  return { root, runner, cwd, run, engine, workers, started, requests, waiting: waiting.promise };
}

test('isolated conversations use private stable directories and resume after shutdown', async (t) => {
  const { root, cwd, run, engine, workers, started, requests } = await fixture(t);
  const thread = 'thr_../../escape';
  assert.equal(await run('one', thread), 'Confirmed.');
  assert.equal(await run('two'), 'Confirmed.');
  assert.equal(await run('three', thread), 'Confirmed.');
  assert.equal(workers.length, 2);
  assert.notEqual(workers[0].cwd, workers[1].cwd);
  for (const worker of workers) {
    assert.equal(dirname(worker.cwd), cwd);
    assert.match(basename(worker.cwd), /^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') assert.equal((await stat(worker.cwd)).mode & 0o077, 0);
  }
  assert.deepEqual(started, ['one', 'two', 'three']);
  assert.equal((await readdir(join(root, 'sessions'))).length, 2);
  await engine.close();
  assert.ok(workers.every(({ peer }) => peer.closed));
  assert.equal(await run('four', thread), 'Confirmed.');
  assert.equal(workers[2].cwd, workers[0].cwd);
  assert.equal(requests.filter((r) => r.method === 'session/new').length, 2);
  assert.equal(requests.filter((r) => r.method === 'session/resume').length, 1);
});

test(
  'host timing excludes workspace contention and queued follow-ups start in order',
  { timeout: 8000 },
  async (t) => {
    const { run, workers, started } = await fixture(t);
    await run('first', 'a');
    let queued;
    await workspaceTurn(workers[0].cwd, undefined, async () => {
      queued = Promise.all([run('second', 'a'), run('third', 'a')]);
      assert.equal(await run('other', 'b'), 'Confirmed.');
      assert.deepEqual(started, ['first', 'other']);
    });
    assert.deepEqual(await queued, ['Confirmed.', 'Confirmed.']);
    assert.deepEqual(started, ['first', 'other', 'second', 'third']);
    assert.equal(workers.length, 2);
  },
);

test(
  'one stalled host blocks only its own conversation and never triggers queued work after cancellation',
  { timeout: 8000 },
  async (t) => {
    const { run, waiting, engine, workers, started } = await fixture(t);
    const slow = assert.rejects(run('wait', 'a'));
    await waiting;
    const controller = new AbortController();
    const cancelled = assert.rejects(run('cancelled', 'a', controller.signal));
    assert.equal(await run('other', 'b'), 'Confirmed.');
    controller.abort();
    const queued = assert.rejects(run('queued', 'a'));
    assert.deepEqual(started, ['wait', 'other']);
    await engine.close();
    await Promise.all([slow, cancelled, queued]);
    assert.deepEqual(started, ['wait', 'other']);
    assert.ok(workers.every(({ peer }) => peer.closed));
  },
);

test('a full isolated pool evicts idle workers and each chat expires independently', async (t) => {
  const { run, workers, requests } = await fixture(t);
  const idle = 15 * 60_000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const id of ['one', 'two', 'three', 'four']) await run(id);
  await run('again', 'one');
  await run('five');
  assert.equal(workers.filter((w) => !w.peer.closed).length, 4);
  assert.equal(workers[1].peer.closed, true);
  assert.equal(workers[0].peer.closed, false);
  t.mock.timers.tick(idle / 2);
  await run('active', 'one');
  t.mock.timers.tick(idle / 2);
  await run('resume', 'two');
  assert.equal(requests.filter((r) => r.method === 'session/resume').length, 1);
  assert.equal(workers[0].peer.closed, false);
  assert.ok(workers.slice(1, 5).every((w) => w.peer.closing));
});

test('an exited isolated host frees a slot ahead of the least recently used warm worker', async (t) => {
  const { run, workers } = await fixture(t);
  for (const id of ['one', 'two', 'three', 'four']) await run(id);
  await workers[3].peer.close();
  await run('five');
  for (const id of ['one', 'two', 'three']) await run('again-' + id, id);
  assert.equal(workers.length, 5);
  assert.ok(workers.slice(0, 3).every(({ peer }) => !peer.closed));
});

test('isolated workers reject a different workspace or a replaced conversation directory', async (t) => {
  const { root, cwd, runner, run, workers, started } = await fixture(t);
  runner.cwd = root;
  await assert.rejects(run('denied'), /workspace/i);
  runner.cwd = cwd;
  assert.equal(await run('safe'), 'Confirmed.');
  const saved = workers[0].cwd;
  await rename(saved, saved + '-saved');
  await symlink(root, saved, 'junction');
  await assert.rejects(run('replaced', 'safe'), /directory/i);
  assert.deepEqual(started, ['safe']);
});

// Hold the old process open before shutdown starts. Other warm sessions can
// continue, but the vacated slot and the same session ID remain unavailable.
async function retiringPool(t) {
  const f = await fixture(t);
  for (const id of ['one', 'two', 'three', 'four']) await f.run(id);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const first = f.workers[0].peer;
  const close = first.close.bind(first);
  t.mock.method(first, 'close', async () => {
    started.resolve();
    await gate.promise;
    await close();
  });
  return { ...f, retiring: started.promise, release: gate.resolve };
}

test('retiring an idle worker delays only the replacement and a resume of that same session', async (t) => {
  const { run, workers, started, retiring, release } = await retiringPool(t);
  const fifth = run('five');
  await retiring;
  const hot = run('hot', 'four');
  const resume = run('resume', 'one');
  try {
    await t.waitFor(() => assert.ok(started.includes('hot')), { timeout: 5000 });
    assert.equal(await hot, 'Confirmed.');
    await t.waitFor(() => assert.equal(workers[1].peer.closed, true), { timeout: 5000 });
    assert.equal(workers.length, 4);
    assert.deepEqual(started, ['one', 'two', 'three', 'four', 'hot']);
  } finally {
    release();
    await Promise.all([hot, fifth, resume]);
  }
  assert.equal(workers.filter(({ peer }) => !peer.closed).length, 4);
});

test('closing a pool during eviction never starts its waiting replacement', async (t) => {
  const { run, engine, workers, started, retiring, release } = await retiringPool(t);
  const cancelled = assert.rejects(run('cancelled'));
  await retiring;
  const stopped = engine.close();
  release();
  await Promise.all([cancelled, stopped]);
  assert.ok(workers.every(({ peer }) => peer.closed));
  assert.deepEqual(started, ['one', 'two', 'three', 'four']);
});

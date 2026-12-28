import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { drain } from '../../../scripts/listener/drains.mjs';
import { locked, probeMailbox, processRun } from '../../../scripts/listener/context.mjs';
import { forwardCheck } from '../../../scripts/listener/process.mjs';
import { watch } from '../../../scripts/listener/watch.mjs';
import { readState, takeLock, writeState } from '../../../scripts/shared/private-state.mjs';

test(
  'a finished runner drains its final output without waiting for a helper that inherited stdout',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const kill = process.kill;
    const groups = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL') groups.push(-pid);
      return kill(pid, signal);
    });
    const script = `
    const helper=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],
      { stdio:['ignore','inherit','ignore'] });
    helper.unref();
    process.stdout.write(process.pid+'\\n'+'x'.repeat(262144));
  `;
    const result = await processRun([process.execPath, '-e', script], { timeout: 5000 });
    const [pid, output] = result.split('\n');
    assert.equal(output, 'x'.repeat(262144));
    assert.deepEqual(groups, [Number(pid)]);
  },
);

const message = (id, thread = id) => ({ id: 'msg_' + id, thread_id: 'thr_' + thread });
async function fixture(t) {
  const root = await tempDirectory(t, 'relay-independent-');
  const at = (name) => join(root, name);
  const identity = {
    url: 'https://relay.example.test',
    principal_id: 'agt_test',
    token: 'fixture',
  };
  const profile = at('profile.json');
  await writeState(profile, identity);
  const runner = {
    cwd: root,
    timeout_seconds: 10,
    input_protocol: 'openrelay-wake-v1',
    argv: [process.execPath, '-e', 'process.stdin.resume()'],
  };
  const stats = { active: 0, peak: 0, sizes: [] };
  async function run(items, options = {}) {
    const {
      states = [],
      more = false,
      pending = false,
      unacked = false,
      mismatch = false,
      reverse = false,
    } = options;
    async function api({ path }, request) {
      if (path === '/inbox') {
        assert.equal(request.headers['X-OpenRelay-Managed'], '1');
        return { claims: true, items, has_more: more };
      }
      if (path === '/receiver/claim')
        return {
          items: request.body.messages.map(({ message_id }, i) => ({
            message_id: mismatch ? 'msg_unexpected' : message_id,
            state: states[i] ?? 'claimed',
          })),
        };
      if (path === '/probe')
        return { agent: { id: identity.principal_id }, membership_cursor: '0', pending };
      assert.ok(path.endsWith('/receipts'));
      stats.peak = Math.max(stats.peak, ++stats.active);
      await tick();
      stats.active--;
      const recipients = [
        { recipient_id: 'agt_other', acked_at: 'earlier' },
        { recipient_id: identity.principal_id, acked_at: unacked ? null : 'now' },
      ];
      if (!request?.query) {
        stats.sizes.push(1);
        return { recipients };
      }
      const ids = new URLSearchParams(request.query).get('message_ids').split(',');
      stats.sizes.push(ids.length);
      if (reverse) ids.reverse();
      return { items: ids.map((message_id) => ({ message_id, recipients })) };
    }
    const ctx = {
      at,
      root,
      profile,
      identity,
      env: { HOME: root },
      paths: { status: at('status.json') },
      api,
    };
    const state = { model_started: false, membership_changed: false };
    await drain(ctx, runner, state);
    return state;
  }
  return { run, stats };
}

test('a page settled by the server advances to the next managed inputs without launching a worker', async (t) => {
  const { run } = await fixture(t);
  const first = await run([message(1), message(2)], {
    states: ['limited', 'handled'],
    more: true,
    pending: true,
  });
  assert.equal(first.model_started, false);
  assert.equal(first.error, undefined);
  assert.equal(first.more_available, true);
  const last = await run([message(3)]);
  assert.equal(last.acknowledged, 1);
  assert.equal(last.more_available, undefined);
});

test('a managed ACK can trigger pickup of a mid-turn arrival without retrying outstanding claims', async (t) => {
  const { run } = await fixture(t);
  const complete = await run([message(1)], { pending: true });
  assert.equal(complete.acknowledged, 1);
  assert.equal(complete.more_available, true);
  const interrupted = await run([message(2)], { pending: true, unacked: true });
  assert.equal(interrupted.acknowledged, 0);
  assert.equal(interrupted.more_available, undefined);
  assert.match(interrupted.error, /already claimed/);
  const blocked = await run([], { pending: true, more: true });
  assert.equal(blocked.more_available, undefined);
  assert.equal(blocked.model_started, false);
  assert.match(blocked.error, /already claimed/);
});

test('an independent watch keeps probe cooldowns while redacting the server diagnostic', async (t) => {
  const root = await tempDirectory(t, 'relay-probe-cooldown-');
  const profile = join(root, 'profile.json');
  const identity = {
    url: 'https://relay.example.test',
    principal_id: 'agt_test',
    token: 'fixture',
  };
  await writeState(profile, identity);
  const cooldown = { status: 429, retryAfter: '60' };
  const api = async () => {
    throw Object.assign(Error('Private diagnostic'), cooldown);
  };
  const ctx = { env: {}, identity, profile, api };
  const message = 'Runtime failed (1).';
  await assert.rejects(probeMailbox({ ...ctx, nativeEngine: null }), { message, ...cooldown });
  await assert.rejects(probeMailbox(ctx), (error) => {
    assert.equal(error.message, message);
    assert.equal(error.status, undefined);
    assert.equal(error.retryAfter, undefined);
    return true;
  });
});

test('a skipped check wakes on lock release and retains its fallback for a missed release', async (t) => {
  const root = await tempDirectory(t, 'relay-lock-wake-');
  const at = (name) => join(root, name);
  const ctx = {
    root,
    at,
    settings: { runner_file: at('runner.json') },
    env: { OPENRELAY_EVENT_STREAM: '0' },
  };
  const path = at('lock.json');
  const release = await takeLock(path);
  let attempts = 0,
    acquired = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = new Set(process.listeners('SIGTERM'));
  const running = watch(ctx, async () => {
    const result = await locked(path, async () => {
      acquired++;
      return { success: true };
    });
    attempts++;
    return result;
  });
  try {
    const wait = (check) => t.waitFor(check, { timeout: 10000 });
    await wait(async () => assert.ok((await forwardCheck(root, 'more'))?.forwarded));
    await wait(() => assert.equal(attempts, 1));
    t.mock.timers.tick(1000);
    await wait(() => assert.equal(attempts, 2));
    assert.equal(acquired, 0);
    await release();
    // Keep the clock frozen. Only the file notification can prompt a retry.
    await wait(() => assert.equal(attempts, 3));
    assert.equal(acquired, 1);
  } finally {
    await release();
    process.listeners('SIGTERM').find((handler) => !original.has(handler))?.();
    await running;
  }
});

test('a periodic check hands mid-turn arrivals to the watch without SSE or replaying unacknowledged pages', async (t) => {
  const { root, url, owner, call } = await deliveryFixture(t);
  const { principal, token } = await call('/agents', owner.access_key, { name: 'Reporter' });
  const cli = resolve('cli/openrelay.mjs');
  const profile = join(root, 'profile.json');
  const state = profile + '.automation';
  const runner = join(state, 'runner.json');
  const status = join(state, 'status.json');
  const env = {
    HOME: root,
    TMPDIR: tmpdir(),
    OPENRELAY_CONFIG: profile,
    OPENRELAY_EVENT_STREAM: '0',
    OPENRELAY_AUTO_UPDATE: '0',
  };
  await writeState(profile, { url, principal_id: principal.id, token: token.token });
  // The runner leaves the middle page claimed but unacknowledged.
  await writeState(runner, {
    preload_start: true,
    cwd: root,
    timeout_seconds: 10,
    argv: [
      process.execPath,
      '-e',
      `
      const fs = require('node:fs');
      const { inbox } = JSON.parse(fs.readFileSync(0,'utf8').split('OPENRELAY_START_JSON')[1]);
      const ids = inbox.items.map(m => m.id);
      fs.appendFileSync('starts', JSON.stringify(ids)+'\\n');
      if (!inbox.has_more) fetch(process.env.OPENRELAY_URL+'/api/v1/inbox/ack', {
        method:'POST',
        headers:{Authorization:'Bearer '+process.env.OPENRELAY_TOKEN,
          'Content-Type':'application/json','X-OpenRelay-Turn':process.env.OPENRELAY_TURN},
        body:JSON.stringify({message_ids:ids})
      }).then(r => { if (!r.ok) process.exitCode = 1; });`,
    ],
  });
  await writeState(join(state, 'listener.json'), {
    runner_file: runner,
    delivery_mode: 'independent',
    manager: 'process',
    every_seconds: 1800,
    realtime: true,
  });
  const child = spawn(process.execPath, [cli, 'listen', 'watch'], { env, stdio: 'ignore' });
  const stopped = once(child, 'close');
  try {
    const wait = (check) => t.waitFor(check, { timeout: 15000 });
    await wait(async () => assert.ok((await forwardCheck(state, 'more'))?.forwarded));
    assert.equal(await forwardCheck(state), null, 'only a native watch accepts the whole check');
    await wait(async () => {
      assert.equal((await readState(status))?.success, true);
      assert.equal(await readState(join(state, 'lock.json')), null);
    });
    const ids = [];
    async function send() {
      const body = { to: [principal.id], type: 'text', content: 'Input ' + ids.length };
      ids.push((await call('/messages', owner.access_key, body, { send: true })).message.id);
    }
    await send();
    const request = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (target, options) => {
      const response = await request(target, options);
      if (target.endsWith('/receiver/claim')) {
        for (let i = 0; i < 11; i++) await send();
      }
      return response;
    });
    const first = await automation(['run'], { cli, env });
    assert.equal(first.acknowledged, 1);
    assert.equal(first.more_available, true);
    await wait(async () => {
      const last = await readState(status);
      assert.equal(last?.model_started, false);
      assert.match(last.error, /already claimed/);
      assert.equal(last.more_available, undefined);
    });
    const pages = (await readFile(join(root, 'starts'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(pages, [ids.slice(0, 1), ids.slice(1, 11), ids.slice(11)]);
  } finally {
    child.kill('SIGTERM');
    await stopped;
  }
});

test('uncertain claims and mismatched receipts cannot authorize another page', async (t) => {
  const { run } = await fixture(t);
  const items = [message(1, 'same'), message(2, 'same')];
  for (const state of ['replied', 'busy', 'changed']) {
    await assert.rejects(
      run(items, { states: [state, 'handled'], more: true, pending: true }),
      /Reconcile/,
    );
  }
  await assert.rejects(
    run(items, { reverse: true, more: true, pending: true }),
    /Incomplete thread receipts/,
  );
  await assert.rejects(
    run(items, { mismatch: true, more: true, pending: true }),
    /Invalid delivery reservation/,
  );
});

test('thread batches and single receipts share four bounded request slots', async (t) => {
  const { run, stats } = await fixture(t);
  const messages = Array.from({ length: 100 }, (_, i) =>
    message(i, i < 51 ? 'large' : i < 97 ? Math.floor((i - 51) / 2) : i),
  );
  assert.equal((await run(messages)).acknowledged, 100);
  assert.equal(stats.peak, 4);
  assert.equal(stats.sizes.length, 28);
  assert.equal(Math.max(...stats.sizes), 50);
});

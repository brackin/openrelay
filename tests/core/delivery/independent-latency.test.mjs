import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { drain } from '../../../scripts/listener/drains.mjs';
import { processRun } from '../../../scripts/listener/context.mjs';
import { writeState } from '../../../scripts/shared/private-state.mjs';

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

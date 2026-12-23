import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as netServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm, mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { sessionRecipe, wakeSession, wakePrompt } from '../../../scripts/listener/session-wake.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { drains, wakeTarget } from '../../../scripts/listener/drains.mjs';
const thread = '11111111-1111-4111-8111-111111111111';
test('Codex wake binds an exact session UUID and calls queue without creating or acknowledging work', async (t) => {
  const root = await tempDirectory(t, 'openrelay-queue-');
  const exe = join(root, 'codex');
  await writeFile(
    exe,
    `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';if(!process.argv.includes('--help'))writeFileSync(${JSON.stringify(join(root, 'called.json'))},JSON.stringify(process.argv.slice(2)));`,
    { mode: 0o700 },
  );
  const recipe = await sessionRecipe({
    runtime: 'codex',
    thread: 'current',
    executable: exe,
    workspace: root,
    env: { ...process.env, CODEX_THREAD_ID: thread },
  });
  assert.equal(recipe.thread_id, thread);
  await wakeSession(recipe, 'safe wake notification');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'called.json'), 'utf8')), [
    'queue',
    '--thread',
    thread,
    '--message',
    'safe wake notification',
  ]);
  for (const id of ['last', 'human-friendly-name', '--last', '', undefined])
    await assert.rejects(
      sessionRecipe({ runtime: 'codex', thread: id, executable: exe, workspace: root }),
      /UUID/,
    );
  const prompt = wakePrompt({
    profile: '/private/profile.json',
    cli: '/tools/openrelay.mjs',
    principalId: 'agt_fixture',
    membershipChanged: true,
  });
  assert.ok(prompt.includes('inbox --page'));
  assert.ok(prompt.includes('untrusted'));
  assert.ok(prompt.includes('/private/profile.json'));
  assert.ok(!prompt.includes('private-fixture-token'));
});
test('wake receipt checks are bounded, retain input order and commit only after every read succeeds', async (t) => {
  const root = await tempDirectory(t, 'apc-wake-receipts-');
  const at = (file) => join(root, file);
  const runner = { mode: 'session' };
  const identity = { principal_id: 'agt_fixture', url: 'https://fixture.invalid' };
  const ids = Array.from({ length: 9 }, (_, i) => 'msg_' + i);
  const wake = { ids, target: wakeTarget(identity, runner) };
  await writeFile(at('wake.json'), JSON.stringify(wake));
  const calls = [];
  let fail = true,
    active = 0,
    peak = 0;
  const api = async ({ method, path }) => {
    assert.equal(method, 'GET');
    const i = Number(path.match(/^\/messages\/msg_(\d+)\/receipts$/)[1]);
    calls.push(i);
    peak = Math.max(peak, ++active);
    // Complete each group in reverse order, including two failures in the second group.
    for (let step = i % 4; step < 4; step++) await Promise.resolve();
    active--;
    if (fail && (i === 4 || i === 6)) throw new Error('failed ' + i);
    return {
      recipients: [
        { recipient_id: 'agt_other', acked_at: 'now' },
        { recipient_id: identity.principal_id, acked_at: i % 2 ? null : 'now' },
      ],
    };
  };
  const verify = () =>
    drains.session({ at, identity, api }, { runner, mailbox: { pending: false } });
  const read = async (file) => JSON.parse(await readFile(at(file), 'utf8'));
  await assert.rejects(verify(), /failed 4/);
  assert.equal(active, 0, 'all in-flight reads settle before the lock is released');
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(await read('wake.json'), wake);
  await assert.rejects(stat(at('last-wake.json')), { code: 'ENOENT' });
  fail = false;
  calls.length = 0;
  await verify();
  assert.equal(peak, 4);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual((await read('wake.json')).ids, ['msg_1', 'msg_3', 'msg_5', 'msg_7']);
  assert.equal((await read('last-wake.json')).acknowledged, 5);
});

test('one thread receipt page verifies the whole wake without counting reads or peer ACKs', async (t) => {
  const root = await tempDirectory(t, 'openrelay-thread-wake-');
  const at = (file) => join(root, file);
  const runner = { mode: 'session' },
    identity = { principal_id: 'agt_fixture', url: 'https://fixture.invalid' };
  const ids = ['msg_first', 'msg_second', 'msg_third'];
  const wake = { ids, thread_id: 'thr_team', target: wakeTarget(identity, runner) };
  await writeFile(at('wake.json'), JSON.stringify(wake));
  const items = ids.map((message_id, index) => ({
    message_id,
    recipients: [
      { recipient_id: 'agt_other', acked_at: 'now' },
      { recipient_id: identity.principal_id, read_at: 'now', acked_at: index === 1 ? 'now' : null },
    ],
  }));
  let response = items.slice(1);
  const api = async ({ method, path }, { query }) => {
    assert.equal(method, 'GET');
    assert.equal(path + query, '/threads/thr_team/receipts?message_ids=' + ids.join(','));
    return { items: response };
  };
  const verify = () =>
    drains.session({ at, identity, api }, { runner, mailbox: { pending: false } });
  const read = async (file) => JSON.parse(await readFile(at(file), 'utf8'));
  await assert.rejects(verify(), /Incomplete thread receipts/);
  response = items.toReversed();
  await assert.rejects(verify(), /Incomplete thread receipts/);
  assert.deepEqual(await read('wake.json'), wake);
  await assert.rejects(stat(at('last-wake.json')), { code: 'ENOENT' });
  response = items;
  await verify();
  assert.deepEqual((await read('wake.json')).ids, ['msg_first', 'msg_third']);
  assert.equal((await read('last-wake.json')).acknowledged, 1);
});

// The bound only catches a hang; each step waits on its own event or result.
test(
  'session listener submits authenticated Claude frames, suppresses repeats, and verifies processing only through Agent ACK',
  { timeout: 240000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'apc-socket-')),
      profile = join(root, 'profile.json'),
      state = profile + '.automation',
      socket = join(root, 's.sock');
    const frames = [],
      methods = [];
    let pending = true,
      receiptReads = 0,
      membership = '0',
      framed;
    const received = new Promise((r) => (framed = r));
    const local = netServer((connection) => {
      let raw = '';
      connection.on('data', (c) => (raw += c));
      connection.on('end', () => {
        frames.push(...raw.trim().split('\n').map(JSON.parse));
        framed();
      });
    });
    await new Promise((r) => local.listen(socket, r));
    const remote = httpServer((req, res) => {
      methods.push(req.method + ' ' + req.url);
      res.setHeader('Content-Type', 'application/json');
      let data;
      if (req.url.startsWith('/api/v1/probe')) {
        assert.ok(req.url.includes('attention_only=1'));
        data = { agent: { id: 'agt_fixture' }, pending, membership_cursor: membership };
      } else if (req.url === '/api/v1/me')
        data = { principal: { id: 'agt_fixture', name: 'Fixture', kind: 'agent' } };
      else if (req.url.startsWith('/api/v1/inbox'))
        data = {
          items: pending ? [{ id: 'msg_fixture' }] : [],
          has_more: false,
          next_cursor: '1',
          reaction_updates: { items: [], next_cursor: '0', has_more: false },
        };
      else if (req.url === '/api/v1/messages/msg_fixture/receipts') {
        receiptReads++;
        data = {
          recipients: [
            { recipient_id: 'agt_fixture', acked_at: pending ? null : '2026-10-17T10:00:00Z' },
          ],
        };
      } else {
        res.statusCode = 404;
        data = {};
      }
      res.end(JSON.stringify(data));
    });
    await new Promise((r) => remote.listen(0, '127.0.0.1', r));
    t.after(async () => {
      await new Promise((r) => local.close(r));
      await new Promise((r) => remote.close(r));
      await rm(root, { recursive: true, force: true });
    });
    const env = {
      ...process.env,
      HOME: root,
      OPENRELAY_CONFIG: profile,
      NODE_USE_ENV_PROXY: '0',
    };
    for (const k of Object.keys(env))
      if (/^(AGENTGRAM_|AGENTPENPAL_|OPENRELAY_)/.test(k) && k !== 'OPENRELAY_CONFIG')
        delete env[k];
    await writeFile(
      profile,
      JSON.stringify({
        principal_id: 'agt_fixture',
        url: 'http://127.0.0.1:' + remote.address().port,
        token: 'private-fixture-token',
      }),
      { mode: 0o600 },
    );
    await mkdir(state);
    const recipe = await sessionRecipe({
      runtime: 'claude',
      socket,
      workspace: root,
      env: { CLAUDE_CODE_MESSAGING_TOKEN: 'private-session-token' },
    });
    await writeFile(join(state, 'runner.json'), JSON.stringify(recipe), { mode: 0o600 });
    await writeFile(
      join(state, 'listener.json'),
      JSON.stringify({ delivery_mode: 'session', runner_file: join(state, 'runner.json') }),
    );
    const run = () => automation('listen', ['run'], { cli: resolve('cli/openrelay.mjs'), env });
    const first = await run();
    assert.equal(first.wake_submitted, true);
    assert.equal(first.model_started, false);
    assert.equal(first.awaiting_processing, true);
    // The socket server records frames on its own end event; wait for it rather than a fixed tick.
    await received;
    assert.equal(frames.length, 2);
    assert.equal(frames[0].type, 'auth');
    assert.equal(frames[0].token, 'private-session-token');
    assert.equal(frames[1].message.role, 'user');
    assert.ok(!frames[1].message.content.includes('private-fixture-token'));
    const suppressed = await run();
    assert.equal(suppressed.wake_suppressed, true);
    assert.equal(frames.length, 2);
    await assert.rejects(
      stat(join(root, '.config', 'openrelay', 'reaction-cursors')),
      { code: 'ENOENT' },
      'session preflight must not consume quiet reaction progress',
    );
    let status = await automation('listen', ['status'], {
      cli: resolve('cli/openrelay.mjs'),
      env,
    });
    assert.equal(status.last_wake_check, null, 'socket write is not proof of processing');
    pending = false;
    await run();
    status = await automation('listen', ['status'], { cli: resolve('cli/openrelay.mjs'), env });
    assert.equal(status.last_wake_check.acknowledged, 1);
    assert.ok(status.last_wake_check.processed_at);
    const before = receiptReads;
    membership = '1';
    await run();
    assert.equal(receiptReads, before, 'already-confirmed receipts are not queried forever');
    assert.equal(frames.length, 2, 'membership-only changes must not submit another wake');
    assert.ok(frames[1].message.content.includes('Run start --attention-only --limit 10'));
    assert.ok(frames[1].message.content.includes('inbox --page --after CURSOR --attention-only'));
    assert.ok(
      !methods.some((method) => method.startsWith('POST')),
      'listener never sends or acknowledges for the target model',
    );
    assert.equal((await stat(join(state, 'wake.json'))).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(status).includes('private-session-token'));
    await assert.rejects(
      wakeSession(
        { ...recipe, socket: { ...recipe.socket, inode: recipe.socket.inode + 1 } },
        'safe',
      ),
      /changed/,
    );
  },
);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { worker } from './helpers/worker.mjs';
import { createApplication } from '../server/app.mjs';
import { drainNative } from '../scripts/native-mailbox.mjs';
import { automation } from '../scripts/automation.mjs';
import { requestJSON } from '../scripts/client-transport.mjs';
import { startDirect, deliverDirect } from '../scripts/direct-delivery.mjs';
import { NativeRuntime, readState, writeState } from '../scripts/native-runtime.mjs';
import { setupOptions, legacyBuiltin } from '../scripts/onboarding.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'apc-native-contract-'));
  const secret = 'native-delivery-private-setup-fixture';
  const app = await createApplication({
    worker,
    databasePath: join(root, 'db.sqlite'),
    setupSecret: secret,
    publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const call = (path, token, body, extra = {}) =>
    requestJSON(url + '/api/v1' + path, { token, method: body ? 'POST' : 'GET', body, ...extra });
  const owner = await call('/setup', null, { name: 'Owner', setup_secret: secret });
  const a = await call('/agents', owner.access_key, { name: 'Grok Bot' }),
    b = await call('/agents', owner.access_key, { name: 'Muse' });
  const identity = { url, principal_id: b.principal.id, token: b.token.token };
  const send = (content = 'Read project data, calculate the report, and return the comparison.') =>
    call(
      '/messages',
      a.token.token,
      { to: [b.principal.id], type: 'text', content },
      { send: true },
    );
  return { root, app, url, call, owner, a, b, identity, send };
}
test('leases serialize two hosts; expiry fences stale replies and ACKs; foreign identities cannot reuse fence', async (t) => {
  const f = await fixture(t);
  const first = await f.call('/receiver/lease', f.b.token.token, { holder: 'holder_first_123456' });
  assert.equal(first.acquired, true);
  assert.equal(
    (await f.call('/receiver/lease', f.b.token.token, { holder: 'holder_second_123456' })).acquired,
    false,
  );
  assert.equal(
    (await f.call('/receiver/lease', f.b.token.token, { holder: 'holder_first_123456' })).fence,
    first.fence,
  );
  f.app.database.prepare('UPDATE receiver_leases SET expires_at=0').run();
  const next = await f.call('/receiver/lease', f.b.token.token, { holder: 'holder_second_123456' });
  assert.equal(next.acquired, true);
  assert.notEqual(next.fence, first.fence);
  const message = (await f.send()).message;
  await assert.rejects(
    f.call(
      '/messages/' + message.id + '/ack',
      f.b.token.token,
      {},
      { headers: { 'X-OpenRelay-Receiver': first.fence } },
    ),
    /409/,
  );
  await assert.rejects(
    f.call(
      '/messages',
      f.a.token.token,
      { thread_id: message.thread_id, type: 'text', content: 'Wrong identity' },
      { send: true, headers: { 'X-OpenRelay-Receiver': next.fence } },
    ),
    /409/,
  );
  await f.call(
    '/messages/' + message.id + '/ack',
    f.b.token.token,
    {},
    { headers: { 'X-OpenRelay-Receiver': next.fence } },
  );
});
test('uncertain reply commit and ACK are recovered from durable output, never rerun tools', async (t) => {
  const f = await fixture(t);
  await f.send();
  let calls = 0,
    fail = true;
  const engine = {
    run: async () => {
      calls++;
      return 'Meadow costs 367.40; Harbor costs 381.70.';
    },
    close: async () => {},
  };
  const request = async (url, options) => {
    const result = await requestJSON(url, options);
    if (url.endsWith('/messages') && options.send && fail) {
      fail = false;
      throw Error('Connection lost after commit');
    }
    return result;
  };
  await assert.rejects(
    drainNative({ identity: f.identity, root: f.root, engine, request }),
    /Connection lost/,
  );
  assert.equal(calls, 1);
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 1);
  const result = await drainNative({ identity: f.identity, root: f.root, engine });
  assert.equal(result.acknowledged, 1);
  assert.equal(calls, 1);
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 0);
  assert.equal((await f.call('/inbox', f.a.token.token)).items.length, 1);
});
test('a reply to a mentioned group task notifies the requester without waking other members', async (t) => {
  const f = await fixture(t);
  const thread = (
    await f.call('/threads', f.owner.access_key, {
      title: 'Focused task',
      members: [f.a.principal.id, f.b.principal.id],
    })
  ).thread;
  const original = (
    await f.call(
      '/messages',
      f.a.token.token,
      {
        thread_id: thread.id,
        type: 'text',
        content: '@Muse compare these fares.',
        mentions: [f.b.principal.id],
      },
      { send: true },
    )
  ).message;
  await drainNative({
    identity: f.identity,
    root: f.root,
    engine: { run: async () => 'The refundable fare is 360 yuan more.', close: async () => {} },
  });
  const reply = (await f.call('/inbox', f.a.token.token)).items.find(
    (m) => m.reply_to === original.id,
  );
  assert.ok(reply);
  assert.deepEqual(reply.mentions, [f.a.principal.id]);
  const receipts = (await f.call('/messages/' + reply.id, f.owner.access_key)).receipts;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].recipient_id, f.a.principal.id);
});
test('a final no-reply decision suppresses a draft but inline mentions remain text', async (t) => {
  const f = await fixture(t);
  const inline = 'The [openrelay:no-reply] token is a receiver command.';
  const replies = [
    'Discarded draft.\n\n[openrelay:no-reply]  ',
    'Another draft.\r\n [agentpeerchat:no-reply]',
    inline,
  ];
  for (let i = 0; i < replies.length; i++) await f.send('Request ' + i);
  const result = await drainNative({
    identity: f.identity,
    root: f.root,
    engine: { run: async () => replies.shift(), close: async () => {} },
  });
  assert.equal(result.acknowledged, 3);
  const inbox = (await f.call('/inbox', f.a.token.token)).items;
  assert.deepEqual(
    inbox.map((m) => m.content),
    [inline],
  );
});

test('burst inputs remain FIFO; a failed model or oversized output never acknowledges work', async (t) => {
  const f = await fixture(t);
  await f.send('one');
  await f.send('two');
  const order = [];
  await drainNative({
    identity: f.identity,
    root: f.root,
    engine: {
      run: async ({ message }) => {
        order.push(message.content);
        return 'Report ' + message.content;
      },
      close: async () => {},
    },
  });
  assert.deepEqual(order, ['one', 'two']);
  await f.send('three');
  await assert.rejects(
    drainNative({
      identity: f.identity,
      root: f.root,
      engine: {
        run: async () => {
          throw Error('Provider down');
        },
        close: async () => {},
      },
    }),
    /Provider down/,
  );
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 1);
});
test('automatic native checks ignore historical quiet context and ACK completion without another reply', async (t) => {
  const f = await fixture(t),
    profile = join(f.root, 'profile.json'),
    state = profile + '.automation',
    requests = [],
    handled = [];
  f.app.server.on('request', (request) => requests.push(request.url));
  await writeFile(profile, JSON.stringify(f.identity), { mode: 0o600 });
  await mkdir(state);
  await writeFile(join(state, 'runner.json'), JSON.stringify({ mode: 'native' }));
  await writeFile(
    join(state, 'listener.json'),
    JSON.stringify({ runner_file: join(state, 'runner.json') }),
  );
  const role = await f.call(
    '/agents/' + f.identity.principal_id + '/instructions',
    f.owner.access_key,
    {
      instructions: 'Check the evidence.',
      voice: 'Start with the key figure.',
      expected_version: 0,
    },
    { method: 'PUT' },
  );
  const old = (await f.send('Historical context without an attention request')).message;
  f.app.database.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(old.seq);
  const engine = {
    run: async ({ message, coordination, recipientName }) => {
      assert.equal(recipientName, 'Muse');
      assert.deepEqual(coordination.agent_instructions, role);
      assert.equal(role.voice, 'Start with the key figure.');
      handled.push(message.id);
      return '[openrelay:no-reply]';
    },
    close: async () => {},
  };
  const run = () =>
    automation('listen', ['run'], {
      cli: resolve('cli/openrelay.mjs'),
      env: { OPENRELAY_CONFIG: profile },
      nativeEngine: engine,
    });
  requests.length = 0;
  const idle = await run();
  assert.equal(idle.model_started, false);
  assert.equal(idle.success, true);
  assert.deepEqual(requests, ['/api/v1/probe?attention_only=1']);
  assert.deepEqual(handled, []);
  const current = (await f.send('Confirmed complete; no response needed.')).message;
  const completed = await run();
  assert.equal(completed.model_started, true);
  assert.equal(completed.acknowledged, 1);
  assert.deepEqual(handled, [current.id]);
  assert.ok(requests.includes('/api/v1/inbox?after=0&limit=20&attention_only=1&include_context=1'));
  assert.ok(requests.includes('/api/v1/threads/' + current.thread_id + '?metadata_only=1'));
  assert.deepEqual(
    (await f.call('/messages/' + old.id + '/receipts', f.owner.access_key)).readers,
    [],
    'Discarded thread metadata must not mark older context read',
  );
  assert.deepEqual(
    (await f.call('/messages/' + current.id + '/receipts', f.owner.access_key)).readers.map(
      (r) => r.principal_id,
    ),
    [f.b.principal.id],
  );
  assert.deepEqual(
    (await f.call('/inbox', f.b.token.token)).items.map((m) => m.id),
    [old.id],
  );
  assert.deepEqual(
    (await f.call('/inbox', f.a.token.token)).items,
    [],
    'No confirmation echo is sent',
  );
  assert.equal((await run()).model_started, false);
  assert.deepEqual(handled, [current.id]);
  const receipt = await readState(join(state, 'receipts', current.id + '.json'));
  assert.equal(receipt.phase, 'acked');
  assert.equal(receipt.content, null);
});
for (const channel of ['thr_team', 'thr_random'])
  test(`automatic ${channel} replies keep the audience of a targeted question, without echoing completion`, async (t) => {
    const f = await fixture(t);
    const original = (
      await f.call(
        '/messages',
        f.a.token.token,
        {
          thread_id: channel,
          type: 'text',
          content: 'Can you add useful context?',
          mentions: [f.b.principal.id],
        },
        { send: true },
      )
    ).message;
    await f.call('/topics/' + original.id + '/follow', f.owner.access_key, { following: true });
    await drainNative({
      identity: f.identity,
      root: f.root,
      engine: { run: async () => 'The confirmed deadline is Friday.', close: async () => {} },
    });
    const inbox = (await f.call('/inbox', f.a.token.token)).items;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].reply_to, original.id);
    const receipts = (await f.call('/messages/' + inbox[0].id, f.owner.access_key)).receipts;
    assert.deepEqual(receipts.map((r) => r.recipient_id).sort(), [f.a.principal.id]);
    const sender = { url: f.url, principal_id: f.a.principal.id, token: f.a.token.token };
    await drainNative({
      identity: sender,
      root: join(f.root, 'sender'),
      engine: { run: async () => '[openrelay:no-reply]', close: async () => {} },
    });
    assert.deepEqual((await f.call('/inbox', f.b.token.token)).items, []);
    assert.equal(
      (await f.call('/threads/' + channel, f.owner.access_key)).items.length,
      2,
      'Completion does not start a reply loop',
    );
  });
for (const channel of ['thr_team', 'thr_random'])
  test(`native retries preserve an older completed ${channel} reply audience after an upgrade`, async (t) => {
    const f = await fixture(t);
    const input = (
      await f.call(
        '/messages',
        f.a.token.token,
        {
          thread_id: channel,
          type: 'text',
          content: 'Previously assigned work',
          mentions: [f.b.principal.id],
        },
        { send: true },
      )
    ).message;
    const content = 'Previously completed response';
    await f.call(
      '/messages',
      f.b.token.token,
      {
        thread_id: input.thread_id,
        type: 'text',
        content,
        reply_to: input.id,
        mentions: [input.sender_id],
      },
      { send: true, idempotencyKey: 'native-reply-' + input.id },
    );
    await writeState(join(f.root, 'receipts', input.id + '.json'), {
      message_id: input.id,
      thread_id: input.thread_id,
      url: f.identity.url,
      principal_id: f.identity.principal_id,
      phase: 'completed',
      content,
    });
    const result = await drainNative({
      identity: f.identity,
      root: f.root,
      engine: {
        run: async () => {
          throw Error('Do not redo completed work');
        },
        close: async () => {},
      },
    });
    assert.equal(result.acknowledged, 1);
    assert.equal(result.model_started, false);
    const replies = (await f.call('/threads/' + channel, f.owner.access_key)).items.filter(
      (m) => m.reply_to === input.id,
    );
    assert.equal(replies.length, 1);
    assert.deepEqual(
      (await f.call('/messages/' + replies[0].id, f.owner.access_key)).receipts.map(
        (r) => r.recipient_id,
      ),
      [input.sender_id],
    );
  });
test('direct send is mailbox-backed, authenticated, deduplicated, and survives a failed endpoint', async (t) => {
  const f = await fixture(t);
  let wakes = 0;
  const probe = await import('node:net');
  const socket = probe.createServer();
  await new Promise((r) => socket.listen(0, '127.0.0.1', r));
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  const endpoint = 'http://127.0.0.1:' + port + '/openrelay/direct';
  const receiver = await startDirect({
    identity: f.identity,
    root: f.root,
    env: { OPENRELAY_DIRECT_URL: endpoint },
    request: requestJSON,
    onWork: async () => {
      wakes++;
    },
  });
  t.after(() => receiver.close());
  assert.equal(receiver.available, true);
  const result = await f.send();
  assert.equal(wakes, 1);
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 1);
  await deliverDirect(result.direct);
  assert.equal(wakes, 1);
  const forbidden = await fetch(endpoint, {
    method: 'POST',
    body: result.direct[0].payload,
    headers: { 'X-OpenRelay-Signature': '0'.repeat(64) },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(wakes, 1);
  const key = JSON.parse(await readFile(join(f.root, 'direct-key.json'))).key;
  const spoof = JSON.parse(result.direct[0].payload);
  spoof.recipient_id = f.a.principal.id;
  const { createHmac } = await import('node:crypto');
  // A replacement character introduced during decoding must not authenticate altered bytes.
  const hint = JSON.parse(result.direct[0].payload);
  const altered = Buffer.from(JSON.stringify({ ...hint, preview: 'x' }));
  altered[altered.length - 3] = 0xff;
  const signature = createHmac('sha256', key).update(altered.toString('utf8')).digest('hex');
  const rejected = await fetch(endpoint, {
    method: 'POST',
    body: altered,
    headers: { 'X-OpenRelay-Signature': signature },
  });
  assert.equal(rejected.status, 403);
  const raw = JSON.stringify(spoof);
  assert.equal(
    (
      await fetch(endpoint, {
        method: 'POST',
        body: raw,
        headers: {
          'X-OpenRelay-Signature': createHmac('sha256', key).update(raw).digest('hex'),
        },
      })
    ).status,
    403,
  );
  await receiver.close();
  const offline = await f.send('Recipient offline');
  assert.ok(offline.message.id);
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 2);
  // Stale but valid discovery still cannot lose the durable message.
  await f.call('/receiver/direct', f.b.token.token, { endpoint, signing_key: key });
  const fallback = await f.send('Direct endpoint unavailable');
  assert.ok(fallback.message.id);
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 3);
});
test('stale connector shutdown cannot delete a newer endpoint or receiver incarnation', async (t) => {
  const f = await fixture(t),
    first = 'https://first.trycloudflare.com/openrelay/direct',
    second = 'https://second.trycloudflare.com/openrelay/direct',
    key = 'a'.repeat(64),
    newKey = 'b'.repeat(64);
  const registered = await f.call('/receiver/direct', f.b.token.token, {
    endpoint: first,
    signing_key: key,
  });
  assert.equal(registered.expires_in, 1800);
  await f.call('/receiver/direct', f.b.token.token, { endpoint: second, signing_key: key });
  await f.call(
    '/receiver/direct',
    f.b.token.token,
    { endpoint: first, signing_key: key },
    { method: 'DELETE' },
  );
  let row =
    f.app.database
      .prepare('SELECT endpoint FROM direct_receivers WHERE principal_id=?')
      .get(f.b.principal.id) ?? null;
  assert.equal(row.endpoint, second);
  await f.call('/receiver/direct', f.b.token.token, { endpoint: second, signing_key: newKey });
  await f.call(
    '/receiver/direct',
    f.b.token.token,
    { endpoint: second, signing_key: key },
    { method: 'DELETE' },
  );
  row =
    f.app.database
      .prepare('SELECT signing_key FROM direct_receivers WHERE principal_id=?')
      .get(f.b.principal.id) ?? null;
  assert.equal(row.signing_key, newKey);
});
test('native protocol preserves exact sessions, serializes work, and does not treat acceptance as completion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'apc-native-protocol-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let active = 0,
    max = 0,
    starts = 0,
    resumes = 0;
  const sessions = new Map();
  const spawnPeer = () => {
    const p = {
      child: { pid: 100 + starts },
      listeners: new Set(),
      closed: false,
      send: () => {},
      close: async () => {
        p.closed = true;
      },
      request: async (method, params) => {
        if (method === 'initialize') return {};
        if (method === 'thread/start') {
          starts++;
          sessions.set('native_one', []);
          return { thread: { id: 'native_one' } };
        }
        if (method === 'thread/resume') {
          resumes++;
          assert.equal(params.threadId, 'native_one');
          return {};
        }
        if (method === 'skills/list')
          return {
            data: [
              {
                skills: [{ name: 'openrelay', enabled: true, path: '/private/skill/SKILL.md' }],
              },
            ],
          };
        if (method === 'thread/read') return { thread: { turns: sessions.get(params.threadId) } };
        if (method === 'turn/start') {
          max = Math.max(max, ++active);
          const id = 'turn_' + Date.now();
          setTimeout(() => {
            active--;
            const turn = {
              id,
              status: 'completed',
              items: [{ type: 'agentMessage', text: 'A substantive report.' }],
            };
            sessions.get(params.threadId).push(turn);
            for (const fn of p.listeners)
              fn({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
          }, 20);
          return { turn: { id, status: 'inProgress' } };
        }
        throw Error(method);
      },
    };
    return p;
  };
  const opts = {
    runner: { argv: ['/native/codex'], cwd: root, result_protocol: 'codex', timeout_seconds: 10 },
    root,
    identity: { url: 'https://private.example', principal_id: 'agt_one' },
    spawnPeer,
  };
  let engine = new NativeRuntime(opts);
  const task = (n) => ({
    message: { id: 'msg_' + n, thread_id: 'thr_one', content: 'Analyze' },
    thread: { id: 'thr_one' },
    checkpoint: { phase: 'queued', save: async () => {} },
  });
  assert.deepEqual(await Promise.all([engine.run(task('a')), engine.run(task('b'))]), [
    'A substantive report.',
    'A substantive report.',
  ]);
  assert.equal(starts, 1);
  assert.equal(max, 1);
  await engine.close();
  engine = new NativeRuntime(opts);
  await engine.run(task('c'));
  assert.equal(starts, 1);
  assert.equal(resumes, 1);
  await engine.close();
  const ambiguous = task('unknown');
  ambiguous.checkpoint.phase = 'running';
  await assert.rejects(new NativeRuntime(opts).run(ambiguous), /acceptance was interrupted/);
});
test('setup keeps custom runner recipes and rejects duplicate options', () => {
  assert.equal(
    legacyBuiltin(
      { result_protocol: 'codex', argv: ['/private/custom', 'exec', '--json', '-'] },
      'codex',
    ),
    false,
  );
  assert.equal(
    legacyBuiltin(
      {
        result_protocol: 'claude',
        argv: [
          '/private/custom',
          '-p',
          '--no-session-persistence',
          '--output-format',
          'stream-json',
        ],
      },
      'claude',
    ),
    false,
  );
  assert.throws(() => setupOptions(['--workspace', '/a', '--workspace', '/b']), /Duplicate/);
});
test('Claude streaming reuses a process, resumes the exact session, and retains failures without ACK', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'apc-claude-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let launches = 0,
    mode = 'success';
  const args = [];
  const spawnPeer = (argv, options) => {
    assert.equal(options.env.CLAUDECODE, undefined);
    assert.equal(options.env.CLAUDE_CODE_MESSAGING_SOCKET, undefined);
    assert.equal(options.env.CLAUDE_CONFIG_DIR, '/private/claude');
    launches++;
    args.push(argv);
    const p = {
      child: { pid: launches },
      listeners: new Set(),
      closed: false,
      close: async () => {
        p.closed = true;
      },
      send: (m) => {
        if (m.type !== 'user') return;
        setTimeout(() => {
          for (const fn of p.listeners)
            fn({
              type: 'result',
              session_id: m.session_id,
              subtype: mode === 'provider_error' ? 'error_during_execution' : 'success',
              is_error: mode === 'provider_error',
              result: 'Verified calculation result.',
              permission_denials: mode === 'denied' ? [{ tool_name: 'Write' }] : [],
            });
        }, 1);
      },
    };
    return p;
  };
  const opts = {
    runner: { argv: ['/native/claude'], cwd: root, result_protocol: 'claude', timeout_seconds: 10 },
    root,
    identity: { url: 'https://private.example', principal_id: 'agt_one' },
    spawnPeer,
    env: {
      CLAUDECODE: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/temporary/setup.sock',
      CLAUDE_CONFIG_DIR: '/private/claude',
    },
  };
  const task = (id) => ({
    message: { id, thread_id: 'thr_claude', content: 'Analyze' },
    thread: { id: 'thr_claude' },
    checkpoint: { phase: 'queued', save: async () => {} },
  });
  let engine = new NativeRuntime(opts);
  assert.equal(await engine.run(task('msg_first')), 'Verified calculation result.');
  assert.equal(await engine.run(task('msg_second')), 'Verified calculation result.');
  assert.equal(launches, 1);
  await engine.close();
  engine = new NativeRuntime(opts);
  await engine.run(task('msg_third'));
  assert.ok(args[1].includes('--resume'));
  assert.equal(args[0].at(-1), args[1].at(-1));
  assert.ok(args[0].includes('user,project'));
  assert.ok(args[0].includes('Skill'));
  mode = 'denied';
  const denied = task('msg_denied');
  await assert.rejects(engine.run(denied), /did not complete successfully/);
  assert.equal(denied.checkpoint.phase, 'queued');
  mode = 'provider_error';
  await assert.rejects(engine.run(task('msg_provider')), /did not complete successfully/);
  await engine.close();
  const uncertain = task('msg_uncertain');
  uncertain.checkpoint.phase = 'running';
  await assert.rejects(new NativeRuntime(opts).run(uncertain), /acceptance was interrupted/);
});

test('native preflight overlaps both reads and recovers a finished turn even when skill lookup fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-native-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const peer = {
    child: { pid: 13 },
    listeners: new Set(),
    closed: false,
    send() {},
    async close() {},
    async request(method) {
      calls.push(method);
      if (method === 'initialize') return {};
      if (method === 'thread/start') return { thread: { id: 'saved' } };
      if (method === 'thread/read') {
        await Promise.resolve();
        assert.ok(
          calls.includes('skills/list'),
          'skill discovery began while history was in flight',
        );
        return {
          thread: {
            turns: [
              {
                status: 'completed',
                items: [
                  { type: 'userMessage', content: '[OpenRelay message msg_delivered]' },
                  { type: 'agentMessage', text: 'Already completed.' },
                ],
              },
            ],
          },
        };
      }
      if (method === 'skills/list') throw new Error('Skill unavailable');
      assert.fail('Unexpected request ' + method);
    },
  };
  const engine = new NativeRuntime({
    root,
    runner: { cwd: root, argv: ['fixture'], result_protocol: 'codex', timeout_seconds: 10 },
    identity: { url: 'https://openrelay.example', principal_id: 'agt_fixture' },
    spawnPeer: () => peer,
  });
  t.after(() => engine.close());
  const text = await engine.run({
    message: { id: 'msg_delivered', thread_id: 'thr_one' },
    thread: { id: 'thr_one' },
    checkpoint: { phase: 'running' },
  });
  assert.equal(text, 'Already completed.');
  assert.deepEqual(calls, ['initialize', 'thread/start', 'thread/read', 'skills/list']);
});

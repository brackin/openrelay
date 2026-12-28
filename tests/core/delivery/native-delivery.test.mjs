import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdir, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { drainNative } from '../../../scripts/listener/native-mailbox.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { requestJSON } from '../../../scripts/shared/transport.mjs';
import { readState, writeState } from '../../../scripts/shared/private-state.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { setupOptions } from '../../../scripts/commands/onboarding.mjs';
async function fixture(t) {
  const { root, app, url, call, owner } = await deliveryFixture(t);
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
test('a listener renews working only for the native turn, never during ACK or idle time', async (t) => {
  const f = await fixture(t);
  const { message } = await f.send();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const renewals = [];
  let renewed;
  const request = async (url, options) => {
    if (url.endsWith('/receiver/lease') && options.method === 'POST') {
      const value = await requestJSON(url, options);
      renewals.push([
        options.body.working_message_id,
        options.headers['X-OpenRelay-Receiver'],
        value.fence,
      ]);
      renewed?.();
      return value;
    }
    if (url.endsWith('/ack')) await tick();
    return requestJSON(url, options);
  };
  async function tick() {
    const done = new Promise((resolve) => {
      renewed = resolve;
    });
    t.mock.timers.tick(30_000);
    await done;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const engine = {
    async run() {
      await tick();
      return '[openrelay:no-reply]';
    },
    async close() {},
  };
  await drainNative({ identity: f.identity, root: f.root, engine, request });
  const fence = renewals[0][2];
  assert.deepEqual(renewals, [
    [undefined, undefined, fence],
    [message.id, fence, fence],
    [undefined, fence, fence],
  ]);
  assert.equal(f.app.database.prepare('SELECT count(*) n FROM receiver_leases').get().n, 0);
});

test('independent recipes recover a lost reservation but never restart an unacknowledged tool', async (t) => {
  const f = await fixture(t);
  const profile = join(f.root, 'profile.json'),
    state = profile + '.automation';
  const runner = join(state, 'runner.json');
  const output = join(f.root, 'executions');
  await writeState(profile, f.identity);
  await writeState(runner, {
    argv: [
      process.execPath,
      '-e',
      "require('node:fs').appendFileSync('executions',process.env.OPENRELAY_TURN+'\\n')",
    ],
    cwd: f.root,
    timeout_seconds: 10,
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner });
  const { message } = await f.send();
  const run = () =>
    automation(['run'], { cli: resolve('cli/openrelay.mjs'), env: { OPENRELAY_CONFIG: profile } });
  const realFetch = globalThis.fetch;
  const dropped = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const result = await realFetch(input, init);
    if (String(input).endsWith('/receiver/claim')) {
      await result.text();
      throw Error('Lost reservation response');
    }
    return result;
  });
  await assert.rejects(run());
  dropped.mock.restore();
  const started = await run();
  assert.equal(started.model_started, true);
  assert.equal(started.acknowledged, 0);
  assert.equal(started.success, false);
  assert.match(started.error, /already claimed/);
  const waiting = await run();
  assert.equal(waiting.model_started, false);
  assert.equal(waiting.pending_after, true);
  assert.equal(waiting.success, false);
  assert.match(waiting.error, /already claimed/);
  const attempts = (await readFile(output, 'utf8')).trim().split('\n');
  assert.equal(attempts.length, 1);
  const journal = await readState(join(state, 'turn-' + attempts[0] + '.json'));
  assert.deepEqual(journal.messages, [{ message_id: message.id, revision: 0 }]);
  assert.equal(journal.started, true);
  assert.equal(JSON.stringify(journal).includes(f.identity.token), false);
});

test('a lost delivery reservation response survives a receiver restart without losing the input', async (t) => {
  const f = await fixture(t);
  const { message } = await f.send();
  let runs = 0;
  const engine = {
    run: async () => {
      runs++;
      return 'Finished once';
    },
    close: async () => {},
  };
  const request = async (url, options) => {
    const response = await requestJSON(url, options);
    if (url.endsWith('/receiver/claim')) throw Error('Lost reservation response');
    return response;
  };
  await assert.rejects(drainNative({ ...f, engine, request }), /Lost reservation response/);
  assert.equal(runs, 0);
  assert.equal((await drainNative({ ...f, engine })).acknowledged, 1);
  assert.equal(runs, 1);
  assert.equal((await readState(join(f.root, 'receipts', message.id + '.json'))).phase, 'acked');
  assert.equal((await f.call('/inbox', f.a.token.token)).items.length, 1);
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
    'Another draft.\r\n [openrelay:no-reply]',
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

test('an interrupted turn stays pending without holding up later messages', async (t) => {
  const f = await fixture(t);
  const stuck = (await f.send('one')).message;
  const receipts = join(f.root, 'receipts');
  await mkdir(receipts, { recursive: true });
  await writeState(join(receipts, stuck.id + '.json'), {
    message_id: stuck.id,
    thread_id: stuck.thread_id,
    url: f.identity.url,
    principal_id: f.identity.principal_id,
    phase: 'running',
  });
  const engine = new NativeRuntime({
    root: f.root,
    runner: { cwd: f.root, argv: ['fixture'], result_protocol: 'claude', timeout_seconds: 10 },
    identity: f.identity,
  });
  const interrupted = engine.run.bind(engine);
  const answered = [];
  engine.run = async (input) => {
    if (input.checkpoint.phase === 'running') return interrupted(input);
    answered.push(input.message.content);
    return 'Report ' + input.message.content;
  };
  const drain = () => drainNative({ identity: f.identity, root: f.root, engine });
  // More than one page follows the interrupted message.
  for (let i = 0; i < 21; i++) await f.send('later ' + i);
  await assert.rejects(drain(), (error) => {
    assert.ok(error.message.includes(stuck.id));
    assert.match(error.message, /openrelay ack/);
    return true;
  });
  assert.equal(answered.length, 21);
  const pending = async () => (await f.call('/inbox', f.b.token.token)).items.map((m) => m.id);
  assert.deepEqual(await pending(), [stuck.id], 'never rerun and never acknowledged');
  await f.call('/messages/' + stuck.id + '/ack', f.b.token.token, {});
  assert.equal((await drain()).acknowledged, 0);
  await engine.close();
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
  const avatarHeaders = [];
  f.app.server.on('request', (request) => {
    requests.push(request.url);
    if (request.url.includes('include_context=1'))
      avatarHeaders.push(request.headers['x-openrelay-omit-avatar']);
  });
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
    automation(['run'], {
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
  const pages = requests.filter((url) => url.startsWith('/api/v1/inbox?'));
  assert.equal(pages.length, 2, 'one attention page and one final empty check');
  assert.deepEqual(avatarHeaders, ['1', '1']);
  assert.match(pages[0], /^\/api\/v1\/inbox\?after=0&limit=20&/);
  for (const page of pages) {
    const query = new URLSearchParams(page.split('?')[1]);
    assert.equal(query.get('attention_only'), '1');
    assert.equal(query.get('include_context'), '1');
    assert.equal(query.get('include_peers'), '0');
    assert.equal(query.get('include_updates'), '0');
    assert.equal(query.get('reaction_limit'), '1');
  }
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
for (const channel of ['thr_team', 'thr_channel_projects'])
  test(`automatic ${channel} replies keep the audience of a targeted question, without echoing completion`, async (t) => {
    const f = await fixture(t);
    if (channel !== 'thr_team') seedProjectChannel(f.app.database);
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
for (const channel of ['thr_team', 'thr_channel_projects'])
  test(`native retries preserve an older completed ${channel} reply audience after an upgrade`, async (t) => {
    const f = await fixture(t);
    if (channel !== 'thr_team') seedProjectChannel(f.app.database);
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
test('native protocol preserves exact sessions, serializes work, and does not treat acceptance as completion', async (t) => {
  const root = await tempDirectory(t, 'apc-native-protocol-');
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
  // Stopping during the durable checkpoint must leave a retryable item and start no turn.
  const stop = new AbortController();
  const interrupted = task('interrupted');
  const phases = [];
  interrupted.checkpoint.save = async ({ phase }) => {
    phases.push(phase);
    if (phase === 'running') stop.abort();
  };
  const stopping = new NativeRuntime({ ...opts, signal: stop.signal });
  await assert.rejects(stopping.run(interrupted), /stopped before native acceptance/);
  await stopping.close();
  assert.deepEqual(phases, ['running', 'queued']);
  assert.equal(active, 0);

  // A crash after checkpointing but before learning whether the host accepted
  // the turn leaves no turn ID. Absence of history cannot authorize a replay.
  const ambiguous = task('unknown');
  Object.assign(ambiguous.checkpoint, { phase: 'running', native_id: 'native_one' });
  await assert.rejects(new NativeRuntime(opts).run(ambiguous), /interrupted before its result/);
});
test('setup rejects duplicate workspace options', () => {
  assert.throws(() => setupOptions(['--workspace', '/a', '--workspace', '/b']), /Duplicate/);
});
test('Claude streaming reuses a process, resumes the exact session, and retains failures without ACK', async (t) => {
  const root = await tempDirectory(t, 'apc-claude-contract-');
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
  // A resident process is insufficient proof of which session owns new work.
  await rename(join(root, 'sessions'), join(root, 'saved'));
  await assert.rejects(engine.run(task('msg_missing_binding')), /interrupted before its result/);
  await rename(join(root, 'saved'), join(root, 'sessions'));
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
  await assert.rejects(new NativeRuntime(opts).run(uncertain), /interrupted before its result/);
});

test('native preflight overlaps session startup with skill discovery and recovers a finished turn even when skill lookup fails', async (t) => {
  const root = await tempDirectory(t, 'openrelay-native-preflight-');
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
      if (method === 'thread/start') {
        await Promise.resolve();
        assert.ok(calls.includes('skills/list'), 'skill discovery began during startup');
        return { thread: { id: 'saved' } };
      }
      if (method === 'thread/read') {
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
    // Legacy queued receipts may still have a completed turn in history.
    checkpoint: { phase: 'queued' },
  });
  assert.equal(text, 'Already completed.');
  assert.deepEqual(calls, ['initialize', 'thread/start', 'skills/list', 'thread/read']);
});

test('lease loss during metadata or queued work cannot start a native turn', async (t) => {
  const f = await fixture(t);
  const { message } = await f.send();
  t.mock.timers.enable({ apis: ['setInterval'] });
  let stage = 'metadata',
    starts = 0;
  const engine = new NativeRuntime({
    root: f.root,
    identity: f.identity,
    runner: { cwd: f.root, argv: ['fixture'], result_protocol: 'codex', timeout_seconds: 10 },
    spawnPeer() {
      starts++;
      throw Error('Started after lease loss');
    },
  });
  const loseLease = async () => {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const request = async (url, options) => {
    if (url.endsWith('/receiver/lease') && options.headers?.['X-OpenRelay-Receiver'])
      return { acquired: false };
    const value = await requestJSON(url, options);
    if (stage === 'metadata' && url.includes('/threads/')) await loseLease();
    return value;
  };
  const drain = () => drainNative({ ...f, engine, request });
  await assert.rejects(drain(), /lost its lease/);
  stage = 'queued';
  const run = engine.run.bind(engine);
  engine.run = (input) => {
    engine.serial = loseLease();
    return run(input);
  };
  await assert.rejects(drain(), /Receiver stopped/);
  assert.equal(starts, 0);
  assert.equal((await readState(join(f.root, 'receipts', message.id + '.json'))).phase, 'queued');
  assert.equal((await f.call('/inbox', f.b.token.token)).items.length, 1);
  assert.equal(f.app.database.prepare('SELECT count(*) n FROM receiver_leases').get().n, 0);
});

test('aborting during ACK never claims that the rest of the mailbox is empty', async (t) => {
  const f = await fixture(t);
  const first = (await f.send('one')).message;
  const second = (await f.send('two')).message;
  const stop = new AbortController();
  const request = async (url, options) => {
    const value = await requestJSON(url, options);
    if (url.includes('/inbox?'))
      return { ...value, items: [first], next_cursor: String(first.seq), has_more: true };
    if (url.endsWith('/ack')) stop.abort();
    return value;
  };
  const engine = {
    signal: stop.signal,
    run: async () => '[openrelay:no-reply]',
    close: async () => {},
  };
  await assert.rejects(drainNative({ ...f, request, engine }), { name: 'AbortError' });
  assert.deepEqual(
    (await f.call('/inbox', f.b.token.token)).items.map((m) => m.id),
    [second.id],
  );
});

test('a stalled native page cannot run a turn, send or ACK', async (t) => {
  const f = await fixture(t);
  await f.send();
  const request = async (url, options) => {
    const value = await requestJSON(url, options);
    return url.includes('/inbox?') ? { ...value, next_cursor: '0' } : value;
  };
  const engine = { run: async () => assert.fail('unusable cursor'), close: async () => {} };
  await assert.rejects(drainNative({ ...f, request, engine }), /Invalid pending mailbox page/);
});

test('unusable native outputs and old invisible results stay pending without blocking later turns', async (t) => {
  const f = await fixture(t);
  const old = (await f.send('old')).message;
  await writeState(join(f.root, 'receipts', old.id + '.json'), {
    message_id: old.id,
    thread_id: old.thread_id,
    url: f.identity.url,
    principal_id: f.identity.principal_id,
    phase: 'completed',
    content: '\u200b',
  });
  const invisible = (await f.send('invisible')).message;
  const oversized = (await f.send('oversized')).message;
  await f.send('answerable');
  const engine = {
    async run({ message, checkpoint }) {
      await checkpoint.save({ phase: 'running' });
      if (message.id === invisible.id) return '\u200b\u2800';
      if (message.id === oversized.id) return 'x'.repeat(16_385);
      return 'Valid answer';
    },
    async close() {},
  };
  await assert.rejects(drainNative({ ...f, engine }), /Interrupted/);
  assert.deepEqual(
    (await f.call('/inbox', f.b.token.token)).items.map((m) => m.id),
    [old.id, invisible.id, oversized.id],
  );
  assert.deepEqual(
    (await f.call('/inbox', f.a.token.token)).items.map((m) => m.content),
    ['Valid answer'],
  );
  assert.equal(
    (await readState(join(f.root, 'receipts', invisible.id + '.json'))).phase,
    'running',
  );
});

test('only new native receipts skip history, and an uncertain turn recovers by its exact header and ID', async (t) => {
  const f = await fixture(t);
  const first = (await f.send('first')).message;
  const second = (await f.send('second')).message;
  const legacy = (await f.send('legacy')).message;
  const receipt = (message) => join(f.root, 'receipts', message.id + '.json');
  await writeState(receipt(legacy), {
    message_id: legacy.id,
    thread_id: legacy.thread_id,
    url: f.identity.url,
    principal_id: f.identity.principal_id,
    phase: 'queued',
  });
  const marker = '[OpenRelay message ' + second.id + ']';
  const turn = (id, content, text) => ({
    id,
    status: 'completed',
    items: [
      { type: 'userMessage', content },
      { type: 'agentMessage', text },
    ],
  });
  let reads = 0,
    resumes = 0,
    starts = 0;
  const peer = {
    listeners: new Set(),
    child: { pid: 10 },
    send() {},
    async close() {},
    async request(method, params) {
      if (method === 'initialize') return {};
      if (method === 'thread/start') return { thread: { id: 'native' } };
      if (method === 'thread/resume') {
        resumes++;
        assert.equal(params.threadId, 'native');
        return {};
      }
      if (method === 'skills/list')
        return { data: [{ skills: [{ name: 'openrelay', path: '/fixture' }] }] };
      if (method === 'thread/read') {
        reads++;
        return {
          thread: {
            id: 'native',
            turns: [
              turn('other', marker, 'Wrong turn ID'),
              turn(
                'accepted',
                [{ type: 'skill' }, { type: 'text', text: marker + '\nQuestion' }],
                'Correct recovery',
              ),
              turn(
                'old-quote',
                '[OpenRelay message msg_other]\n[AgentPeerChat message ' + legacy.id + ']',
                'Quoted legacy marker',
              ),
              turn('old', '[AgentPeerChat message ' + legacy.id + ']\nQuestion', 'Legacy recovery'),
            ],
          },
        };
      }
      assert.equal(method, 'turn/start');
      const message = starts++ === 0 ? first : second;
      assert.equal((await readState(receipt(message))).phase, 'running');
      assert.ok(params.input[1].text.startsWith('[OpenRelay message ' + message.id + ']\n'));
      for (const fn of peer.listeners) {
        if (message === second) {
          fn({ type: 'native_disconnected' });
          continue;
        }
        for (const [turnId, text] of [
          ['unrelated', 'Unrelated output'],
          ['first', 'First answer'],
        ])
          fn({
            method: 'item/completed',
            params: { threadId: 'native', turnId, item: { type: 'agentMessage', text } },
          });
        fn({
          method: 'turn/completed',
          params: { threadId: 'native', turn: { id: 'first', status: 'completed' } },
        });
      }
      return { turn: { id: message === first ? 'first' : 'accepted' } };
    },
  };
  const drain = () =>
    drainNative({
      ...f,
      engine: new NativeRuntime({
        ...f,
        runner: { cwd: f.root, argv: ['fixture'], result_protocol: 'codex', timeout_seconds: 10 },
        spawnPeer: () => peer,
      }),
    });
  await assert.rejects(drain(), /disconnected/);
  assert.equal(reads, 0);
  assert.equal((await readState(receipt(second))).native_turn_id, 'accepted');
  assert.equal((await drain()).acknowledged, 2);
  assert.equal(reads, 2);
  assert.equal(resumes, 1, 'a fresh peer must resume even if its OS reused the PID');
  assert.equal(starts, 2);
  assert.deepEqual(
    (await f.call('/inbox', f.a.token.token)).items.map((m) => m.content),
    ['First answer', 'Correct recovery', 'Legacy recovery'],
  );
});

test('a progress message without a completed local result stays pending on restart', async (t) => {
  const f = await fixture(t);
  const { message } = await f.send();
  const attempt = crypto.randomUUID();
  const token = f.b.token.token;
  await f.call('/receiver/claim', token, {
    attempt,
    messages: [{ message_id: message.id, revision: 0 }],
  });
  await f.call(
    '/messages',
    token,
    { reply_to: message.id, type: 'text', content: 'Starting now' },
    { send: true, headers: { 'X-OpenRelay-Turn': attempt } },
  );
  let runs = 0;
  const engine = {
    async run() {
      runs++;
      return 'Never';
    },
    async close() {},
  };
  await assert.rejects(drainNative({ ...f, engine }), /Interrupted/);
  assert.equal(runs, 0);
  assert.equal((await f.call('/inbox', token)).items.length, 1);
});

test('a preloaded recipe sees the next page and a follow-up check runs only unclaimed work', async (t) => {
  const f = await fixture(t);
  const profile = join(f.root, 'profile.json');
  const state = profile + '.automation';
  const runner = join(state, 'runner.json');
  await writeState(profile, f.identity);
  await writeState(runner, {
    preload_start: true,
    argv: [
      process.execPath,
      '-e',
      `
      const fs = require('node:fs');
      const [prompt, data] = fs.readFileSync(0, 'utf8').split('OPENRELAY_START_JSON');
      require('node:assert/strict').doesNotMatch(prompt, /Continue while inbox.has_more/);
      const { inbox } = JSON.parse(data);
      fs.writeFileSync('page.json', JSON.stringify({ more: inbox.has_more, ids: inbox.items.map(m => m.id) }));
    `,
    ],
    cwd: f.root,
    timeout_seconds: 10,
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner });
  const ids = [];
  for (let i = 0; i < 11; i++) ids.push((await f.send()).message.id);
  const run = () =>
    automation(['run'], { cli: resolve('cli/openrelay.mjs'), env: { OPENRELAY_CONFIG: profile } });
  const page = async () => JSON.parse(await readFile(join(f.root, 'page.json'), 'utf8'));
  assert.equal((await run()).more_available, true);
  assert.deepEqual(await page(), { more: true, ids: ids.slice(0, 10) });
  assert.equal((await run()).more_available, undefined);
  assert.deepEqual(await page(), { more: false, ids: ids.slice(10) });
  assert.equal((await run()).model_started, false);
});

test('an unfinished claim beyond the first 50 receipts is reported on the first run', async (t) => {
  const f = await fixture(t);
  const profile = join(f.root, 'profile.json'),
    state = profile + '.automation',
    runner = join(state, 'runner.json');
  await writeState(profile, f.identity);
  await writeState(runner, {
    input_protocol: 'openrelay-wake-v1',
    cwd: f.root,
    timeout_seconds: 10,
    argv: [
      process.execPath,
      '-e',
      `
 const ids=JSON.parse(require('node:fs').readFileSync(0,'utf8')).messages.map(m=>m.id);
 if(ids.length!==51)process.exit(1);
 fetch(process.env.OPENRELAY_URL+'/api/v1/inbox/ack',{
 method:'POST',headers:{Authorization:'Bearer '+process.env.OPENRELAY_TOKEN,'Content-Type':'application/json','X-OpenRelay-Turn':process.env.OPENRELAY_TURN},
 body:JSON.stringify({message_ids:ids.slice(0,50)})}).then(r=>{if(!r.ok)process.exitCode=1})`,
    ],
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner });
  for (let i = 0; i < 51; i++) await f.send('Input ' + i);
  const env = {
    OPENRELAY_CONFIG: profile,
    OPENRELAY_AUTO_UPDATE: '0',
    HOME: f.root,
    PATH: process.env.PATH,
  };
  const run = () => automation(['run'], { cli: resolve('cli/openrelay.mjs'), env });
  const status = await run();
  assert.equal(status.acknowledged, 50);
  assert.equal(status.pending_after, true);
  assert.equal(status.success, false);
  assert.match(status.error, /already claimed/);
  assert.equal((await run()).model_started, false);
});

test('managed envelopes reserve only the messages that fit with the wake instructions', async (t) => {
  const f = await fixture(t);
  const profile = join(f.root, 'profile.json');
  const state = profile + '.automation';
  const runner = join(state, 'runner.json');
  await writeState(profile, f.identity);
  await writeState(runner, {
    input_protocol: 'openrelay-wake-v1',
    cwd: f.root,
    timeout_seconds: 10,
    argv: [
      process.execPath,
      '-e',
      `
      const fs = require('node:fs');
      const input = fs.readFileSync(0);
      const { messages, has_more } = JSON.parse(input);
      const ids = messages.map(m => m.id);
      fs.appendFileSync('pages.jsonl', JSON.stringify({ bytes: input.length, ids, has_more }) + '\\n');
      fetch(process.env.OPENRELAY_URL + '/api/v1/inbox/ack', {
        method: 'POST',
        headers: {Authorization:'Bearer '+process.env.OPENRELAY_TOKEN,'Content-Type':'application/json','X-OpenRelay-Turn':process.env.OPENRELAY_TURN},
        body: JSON.stringify({message_ids: ids})
      }).then(r => { if (!r.ok) process.exitCode=1; });
    `,
    ],
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner });
  const ids = [];
  for (let i = 0; i < 16; i++) ids.push((await f.send('x'.repeat(16030))).message.id);
  const first = await f.call('/inbox?attention_only=1&limit=100', f.identity.token);
  assert.equal(first.items.length, ids.length);
  const run = () =>
    automation(['run'], {
      cli: resolve('cli/openrelay.mjs'),
      env: { OPENRELAY_CONFIG: profile, OPENRELAY_AUTO_UPDATE: '0' },
    });
  assert.equal((await run()).more_available, true);
  assert.equal((await run()).pending_after, false);
  const pages = (await readFile(join(f.root, 'pages.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    pages.map((p) => p.has_more),
    [true, false],
  );
  assert.ok(pages.every((p) => p.bytes <= 256 * 1024));
  assert.deepEqual(
    pages.flatMap((p) => p.ids),
    ids,
  );
});

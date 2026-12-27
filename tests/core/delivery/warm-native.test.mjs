import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { NativePeer } from '../../../scripts/listener/native-peer.mjs';
import { drainNative } from '../../../scripts/listener/native-mailbox.mjs';

// Real pipes and process exits. Only the model hosts are simulated. Record the wire
// protocol in this disposable workspace so assertions don't depend on a worker cache.
async function fakeHost() {
  const { appendFileSync, existsSync } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const { HOST, GATEWAY } = process.env;
  const args = process.argv.slice(2);
  const log = (event) =>
    appendFileSync('events', JSON.stringify({ pid: process.pid, ...event }) + '\n');
  const send = (packet) => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
  log({ args });
  if (args[0] === 'config') return console.log(JSON.stringify(GATEWAY));
  if (args[0] === 'agent') {
    const sessionId = args[args.indexOf('--session-id') + 1];
    return console.log(
      JSON.stringify({ meta: { agentMeta: { sessionId } }, payloads: [{ text: 'Local reply' }] }),
    );
  }
  if (args[0] === 'acp' && existsSync('unsupported')) process.exit(2);
  let count = 0,
    permission;
  for await (const line of createInterface({ input: process.stdin })) {
    const event = JSON.parse(line);
    const { id, method, params } = event;
    const respond = (result) => send({ id, result });
    log(event);
    if (HOST === 'claude') {
      send({
        type: 'result',
        session_id: event.session_id,
        subtype: 'success',
        result: 'Confirmed.',
      });
      continue;
    }
    if (HOST === 'codex') {
      if (method === 'initialize') respond({});
      if (method === 'thread/start') respond({ thread: { id: 'conversation' } });
      if (method === 'thread/resume') respond({ thread: { id: params.threadId } });
      if (method === 'skills/list')
        respond({ data: [{ skills: [{ name: 'openrelay', path: '/fixture/SKILL.md' }] }] });
      if (method === 'turn/start') {
        const turn = {
          id: 'turn_' + ++count,
          status: 'completed',
          items: [{ type: 'agentMessage', text: 'Confirmed.' }],
        };
        respond({ turn });
        send({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
      }
      continue;
    }
    if (event.jsonrpc !== '2.0') process.exit(3);
    const update = (sessionId, changes) =>
      send({ method: 'session/update', params: { sessionId, update: changes } });
    const chunk = (sessionId, text, messageId = 'final') =>
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text },
      });
    if (method === 'initialize') {
      respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: HOST === 'opencode' ? {} : { resume: {}, close: {} },
        },
      });
    } else if (method === 'session/close') {
      respond({});
    } else if (method === 'session/new') {
      respond({ sessionId: 'session_' + ++count });
    } else if (method === 'session/load' || method === 'session/resume') {
      chunk(params.sessionId, 'Old transcript');
      respond(existsSync('different') ? { sessionId: 'wrong' } : {});
    } else if (id === 'approval') {
      send({ id: permission, result: { stopReason: 'end_turn' } });
    } else if (method === 'session/prompt') {
      const sid = params.sessionId;
      const input = params.prompt[0].text;
      if (input.startsWith('[OpenRelay message msg_crash]') || existsSync('crash')) process.exit(1);
      if (input.startsWith('[OpenRelay message msg_permission]')) {
        permission = id;
        chunk(sid, 'Never publish this.');
        send({
          method: 'session/request_permission',
          id: 'approval',
          params: {
            sessionId: sid,
            options: [
              { kind: 'allow_once', optionId: 'grant' },
              { kind: 'reject_once', optionId: 'decline' },
            ],
          },
        });
        continue;
      }
      if (input.startsWith('[OpenRelay message msg_wait]')) {
        chunk(sid, 'Partial answer');
        continue;
      }
      chunk(sid, 'Draft before a tool', 'draft');
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'in_progress' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      if (!input.startsWith('[OpenRelay message msg_tool]')) {
        chunk(sid, 'Discard earlier message', 'progress');
        chunk(sid, 'Con');
        chunk('other_session', 'Wrong recipient');
        update(sid, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Internal' },
        });
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Child' },
          _meta: { 'opencode/child-session': { id: 'child' } },
        });
        chunk(sid, 'firmed.');
      }
      respond({
        stopReason: input.startsWith('[OpenRelay message msg_incomplete]')
          ? 'max_tokens'
          : 'end_turn',
      });
    }
  }
}

async function setup(t, host, options = {}) {
  const root = await tempDirectory(t, 'relay-warm-');
  const cli = join(root, 'fake-host');
  await writeFile(cli, '#!' + process.execPath + '\n(' + fakeHost.toString() + ')();\n', {
    mode: 0o700,
  });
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

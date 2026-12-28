import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';

const skill = { name: 'openrelay', path: '/fixture/SKILL.md' };
const installed = { data: [{ skills: [skill] }] };

// Hold one RPC until the test releases it or the host is closed. No process
// timers or model credentials are needed to exercise cancellation.
async function fixture(t, blocked, turns = []) {
  const root = await tempDirectory(t, 'relay-codex-preflight-');
  const waiting = Promise.withResolvers();
  const response = Promise.withResolvers();
  const calls = [],
    requests = [];
  const peer = {
    child: { pid: 7 },
    listeners: new Set(),
    closed: false,
    send() {},
    async close() {
      this.closed = true;
      if (calls.includes(blocked)) response.reject(Error('Native runtime disconnected.'));
    },
    async request(method, params, timeout) {
      calls.push(method);
      requests.push({ method, params, timeout });
      if (method === blocked) {
        waiting.resolve();
        return response.promise;
      }
      if (method === 'initialize') return {};
      if (method === 'thread/start') return { thread: { id: 'one' } };
      if (method === 'thread/read') return { thread: { id: 'one', turns } };
      if (method === 'skills/list') return installed;
      assert.equal(method, 'turn/start');
      assert.deepEqual(params.input[0], { type: 'skill', ...skill });
      const turn = {
        id: 'new',
        status: 'completed',
        items: [{ type: 'agentMessage', text: 'New answer' }],
      };
      for (const receive of this.listeners)
        receive({ method: 'turn/completed', params: { threadId: 'one', turn } });
      return { turn };
    },
  };
  const engine = new NativeRuntime({
    root,
    identity: { url: 'https://relay.example.test', principal_id: 'agt_one' },
    runner: { cwd: root, argv: ['fixture'], result_protocol: 'codex', timeout_seconds: 300 },
    spawnPeer: () => peer,
  });
  t.after(() => engine.close());
  const controller = new AbortController();
  const checkpoint = { phase: 'queued', save: async () => {} };
  const run = (fresh = false) =>
    engine.run({
      message: { id: 'msg_a', thread_id: 'thr_one' },
      thread: { id: 'thr_one' },
      signal: controller.signal,
      fresh,
      checkpoint,
    });
  return {
    root,
    run,
    peer,
    calls,
    requests,
    checkpoint,
    controller,
    waiting: waiting.promise,
    response,
  };
}

test(
  'Codex recovers the exact completed turn repeatedly without starting skill discovery',
  { timeout: 5000 },
  async (t) => {
    const answer = (id, text) => ({
      id,
      status: 'completed',
      items: [
        { type: 'userMessage', content: '[OpenRelay message msg_a]' },
        { type: 'agentMessage', text },
      ],
    });
    const f = await fixture(t, 'skills/list', [
      answer('other', 'Wrong'),
      answer('saved', 'Saved answer'),
    ]);
    Object.assign(f.checkpoint, { phase: 'running', native_turn_id: 'saved' });
    assert.equal(await f.run(), 'Saved answer');
    assert.equal(await f.run(), 'Saved answer');
    assert.deepEqual(f.calls, ['initialize', 'thread/start', 'thread/read', 'thread/read']);
  },
);

test(
  'an uncertain Codex turn stays interrupted even when discovery stalls',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t, 'skills/list');
    f.checkpoint.phase = 'running';
    await assert.rejects(f.run(), /interrupted before its result/);
    assert.equal(f.calls.includes('turn/start'), false);
    assert.equal(f.checkpoint.phase, 'running');
  },
);

test('a finished Codex turn releases its abort handler without closing the warm peer', async (t) => {
  const f = await fixture(t, 'skills/list');
  const result = f.run();
  await f.waiting;
  f.response.resolve(installed);
  assert.equal(await result, 'New answer');
  f.controller.abort();
  assert.equal(f.peer.closed, false);
});

test('a new Codex turn still requires successful discovery', async (t) => {
  const f = await fixture(t, 'skills/list');
  const result = assert.rejects(f.run(), /Install the Relay skill/);
  await f.waiting;
  f.response.resolve({ data: [] });
  await result;
  assert.equal(f.calls.includes('turn/start'), false);
  assert.equal(f.checkpoint.phase, 'queued');
});

for (const stage of ['initialize', 'thread/start', 'thread/read', 'skills/list', 'turn/start']) {
  test(
    'aborting a blocked Codex ' + stage + ' closes only the active peer',
    { timeout: 5000 },
    async (t) => {
      const f = await fixture(t, stage);
      const failure = assert.rejects(f.run(), /disconnected|interrupt|abort/i);
      await f.waiting;
      f.controller.abort();
      await failure;
      assert.equal(f.peer.closed, true);
      const uncertain = stage === 'turn/start';
      assert.equal(f.checkpoint.phase, uncertain ? 'running' : 'queued');
      assert.equal(f.calls.includes('turn/start'), uncertain);
    },
  );
}

test('fresh Codex work still verifies the exact workspace on every warm turn', async (t) => {
  const f = await fixture(t, 'unused');
  assert.equal(await f.run(true), 'New answer');
  f.checkpoint.phase = 'queued';
  assert.equal(await f.run(true), 'New answer');
  assert.deepEqual(f.calls, [
    'initialize',
    'thread/start',
    'skills/list',
    'turn/start',
    'skills/list',
    'turn/start',
  ]);
  const discovery = f.requests.filter((r) => r.method === 'skills/list');
  for (const request of discovery)
    assert.deepEqual(request.params, { cwds: [f.root], forceReload: true });
  assert.deepEqual(
    f.requests.map((r) => r.timeout),
    [15000, 30000, 15000, undefined, 15000, undefined],
  );
});

test('a timed out Codex preflight retires the peer before accepting a new turn', async (t) => {
  const f = await fixture(t, 'skills/list');
  const result = assert.rejects(f.run(), /expired/);
  await f.waiting;
  f.response.reject(Object.assign(Error('expired'), { code: 'ETIMEDOUT' }));
  await result;
  assert.equal(f.peer.closed, true);
  assert.equal(f.checkpoint.phase, 'queued');
  assert.equal(f.calls.includes('turn/start'), false);
});

for (const missing of [true, false]) {
  test(
    'a Codex completion before ' + (missing ? 'a lost' : 'a delayed') + ' turn/start response',
    { timeout: 5000 },
    async (t) => {
      const f = await fixture(t, 'turn/start');
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const running = f.run(true);
      await f.waiting;
      const input = f.requests.at(-1).params.input;
      const emit = (method, params) => {
        for (const receive of f.peer.listeners) receive({ method, params });
      };
      const answer = { type: 'agentMessage', text: 'Current answer' };
      const user = { type: 'userMessage', content: input };
      const turn = { id: 'current', status: 'completed', items: [user, answer] };
      // An unrelated completion and a quote of this prompt on the same thread
      // cannot shorten the timeout for a model that is still running.
      emit('turn/completed', { threadId: 'other', turn });
      emit('turn/completed', {
        threadId: 'one',
        turn: {
          ...turn,
          id: 'old',
          items: [{ type: 'userMessage', content: '[OpenRelay message msg_b]\n' + input[1].text }],
        },
      });
      t.mock.timers.tick(10000);
      assert.equal(f.peer.closed, false);
      if (missing) {
        const failure = assert.rejects(running, /disconnected/);
        emit('item/completed', { threadId: 'one', turnId: turn.id, item: user });
        emit('turn/completed', { threadId: 'one', turn: { ...turn, items: [answer] } });
        t.mock.timers.tick(2000);
        await failure;
        assert.equal(f.peer.closed, true);
        assert.equal(f.checkpoint.phase, 'running');
        assert.equal(f.checkpoint.native_turn_id, undefined);
      } else {
        emit('turn/completed', { threadId: 'one', turn });
        t.mock.timers.tick(1999);
        f.response.resolve({ turn });
        assert.equal(await running, answer.text);
        t.mock.timers.tick(10000);
        assert.equal(f.peer.closed, false);
        assert.equal(f.checkpoint.native_turn_id, turn.id);
      }
    },
  );
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { installNativeHost } from '../../helpers/native-host.mjs';
import { automation } from '../../../scripts/listener/automation.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { readState, writeState } from '../../../scripts/shared/private-state.mjs';
import { runRelayAgent } from '../../../examples/shared/relay-agent.mjs';
import { handleEchoMessage } from '../../../examples/echo-bot/index.mjs';
import { createAnthropicHandler } from '../../../examples/anthropic-bot/index.mjs';
import { createOpenAiHandler } from '../../../examples/openai-compatible-bot/index.mjs';
import { freezeSqlite, simultaneous } from './simultaneous.mjs';

async function mailbox(t) {
  const { root, app, url, owner, call } = await deliveryFixture(t);
  const { principal, token } = await call('/agents', owner.access_key, { name: 'Reporter' });
  const identity = { url, principal_id: principal.id, token: token.token };
  const { message } = await call(
    '/messages',
    owner.access_key,
    {
      to: [principal.id],
      type: 'text',
      content: 'Prepare a report.',
    },
    { send: true },
  );
  const db = app.database;
  freezeSqlite(db);
  function verify(replies) {
    const row = db
      .prepare(`SELECT d.acked_at, d.settled, t.reply_id
      FROM deliveries d JOIN delivery_turns t USING (recipient_id, message_seq)
      WHERE d.recipient_id=? AND d.message_seq=?`)
      .get(principal.id, message.seq);
    assert.equal(row?.acked_at, new Date().toISOString());
    assert.equal(row.settled, 0);
    const sent = db.prepare('SELECT id FROM messages WHERE sender_id=?').all(principal.id);
    assert.equal(sent.length, replies);
    assert.equal(row.reply_id, sent[0]?.id ?? null);
  }
  return { root, identity, message, verify };
}

// A real independent process receives the claimed envelope, records each invocation
// before doing any work, and acknowledges the exact input under its own claim.
async function acknowledge() {
  const fs = await import('node:fs');
  fs.appendFileSync('starts', 'started\n');
  const { messages } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { OPENRELAY_URL, OPENRELAY_TOKEN, OPENRELAY_TURN } = process.env;
  const response = await fetch(OPENRELAY_URL + '/api/v1/inbox/ack', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + OPENRELAY_TOKEN,
      'Content-Type': 'application/json',
      'X-OpenRelay-Turn': OPENRELAY_TURN,
    },
    body: JSON.stringify({ message_ids: messages.map((m) => m.id) }),
  });
  if (!response.ok) process.exitCode = 1;
}

// Deliver the wake frame immediately so it races the periodic check's file lock.
async function onWake(identity, check) {
  const hint = Promise.withResolvers();
  const signal = AbortSignal.timeout(10_000);
  signal.addEventListener('abort', () => hint.reject(signal.reason));
  const stream = startEventStream({
    identity,
    env: {},
    signal,
    onWork: hint.resolve,
    fetchImpl: async () =>
      new Response('event: inbox\ndata: {}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  });
  try {
    await hint.promise;
    return check();
  } finally {
    await stream.close();
  }
}

for (const mode of ['native', 'independent']) {
  test(
    mode + ' timer and live checks share one invocation, including a retry after ACK',
    async (t) => {
      const { root, identity, message, verify } = await mailbox(t);
      const profile = join(root, 'profile.json');
      const state = profile + '.automation';
      const cli = resolve('cli/openrelay.mjs');
      const host = join(root, 'host');
      const trace = join(root, 'starts');
      const env = { HOME: root, OPENRELAY_CONFIG: profile, HOST: 'hermes', TRACE_FILE: trace };
      const runner = join(state, 'runner.json');
      const recipe =
        mode === 'native'
          ? { mode, argv: [host], result_protocol: 'hermes' }
          : {
              argv: [process.execPath, '-e', '(' + acknowledge.toString() + ')()'],
              input_protocol: 'openrelay-wake-v1',
            };
      if (mode === 'native') await installNativeHost(host);
      await writeState(profile, identity);
      await writeState(runner, { cwd: root, timeout_seconds: 10, ...recipe });
      await writeState(join(state, 'listener.json'), { runner_file: runner, delivery_mode: mode });
      const check = () => automation(['run'], { cli, env });
      const twice = simultaneous(t);
      const first = await twice((index) => (index ? onWake(identity, check) : check()));
      assert.equal(first.filter((r) => r.success && r.acknowledged === 1).length, 1);
      assert.ok(first.some((r) => r.skipped && r.reason === 'already_running'));
      assert.ok((await twice(check)).every((r) => r.skipped || (r.success && !r.model_started)));
      const log = await readFile(trace, 'utf8');
      if (mode === 'native') {
        const prompts = log
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((e) => e.method === 'session/prompt');
        assert.equal(prompts.length, 1);
        assert.equal(
          (await readState(join(state, 'receipts', message.id + '.json'))).phase,
          'acked',
        );
      } else assert.equal(log, 'started\n');
      verify(mode === 'native' ? 1 : 0);
    },
  );
}

const provider = { baseUrl: 'https://model.example.test', model: 'test', apiKey: 'fixture' };
for (const [bot, handler] of [
  ['echo', handleEchoMessage],
  ['Anthropic', createAnthropicHandler(provider)],
  ['OpenAI-compatible', createOpenAiHandler(provider)],
]) {
  test(bot + ' concurrent starter agents claim once across two live streams', async (t) => {
    const { identity, verify } = await mailbox(t);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]);
    const request = globalThis.fetch;
    const barrier = Promise.withResolvers();
    const claims = [];
    signal.addEventListener('abort', barrier.resolve);
    let models = 0;
    // Both agents must see the pending message and claim before the winner can reply.
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url.startsWith(provider.baseUrl + '/')) {
        models++;
        return Response.json({
          content: [{ type: 'text', text: 'Done' }],
          choices: [{ message: { content: 'Done' } }],
        });
      }
      const response = await request(url, init);
      if (url.endsWith('/receiver/claim')) {
        claims.push((await response.clone().json()).items[0].state);
        if (claims.length === 2) barrier.resolve();
        await barrier.promise;
      }
      if (url.endsWith('/inbox/ack') && response.ok) {
        await response.clone().json();
        stop.abort();
      }
      return response;
    });
    const onMessage = t.mock.fn(handler);
    await simultaneous(t)(() => runRelayAgent({ ...identity, signal, onMessage, log() {} }));
    assert.deepEqual(claims.sort(), ['busy', 'claimed']);
    assert.equal(onMessage.mock.callCount(), 1);
    assert.equal(models, bot === 'echo' ? 0 : 1);
    verify(1);
  });
}

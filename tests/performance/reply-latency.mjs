// A real listen watch loop, a loopback server and a disposable Hermes ACP process.
// Only the transport delay and the model's answer are simulated.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { automation } from '../../scripts/listener/automation.mjs';
import { NativePeer } from '../../scripts/listener/native-peer.mjs';
import { readState, writeState } from '../../scripts/shared/private-state.mjs';
import { installNativeHost } from '../helpers/native-host.mjs';
import { deliveryFixture } from '../helpers/native-server.mjs';
import { worker } from '../helpers/worker.mjs';
import { medianMs } from './timing.mjs';

const samples = 5;

// Delay both HTTP legs for the agent only. SSE is a single open response, so
// delay each frame on its way back rather than just delaying the handshake.
function network(mode, half, marks) {
  return {
    async fetch(request, env, ctx) {
      const agent = request.headers.get('Authorization') === marks.authorization;
      const path = new URL(request.url).pathname;
      const turn = marks.turns[marks.completed];
      // A listener can start another pickup while it prepares this prompt.
      // Count only requests that also return before the prompt as round trips.
      if (agent && turn && !turn.prompt) turn.requests++;
      if (agent && half) await sleep(half);
      const response =
        mode === 'sse' && path === '/api/v1/receiver/next'
          ? Response.json({ error: { code: 'not_found', message: 'Not found.' } }, { status: 404 })
          : await worker.fetch(request, env, ctx);
      if (!agent) return response;
      if (path === '/api/v1/receiver/events') {
        const stream = response.body.pipeThrough(
          new TransformStream({
            async transform(chunk, controller) {
              if (half) await sleep(half);
              controller.enqueue(chunk);
              marks.ready.resolve();
            },
          }),
        );
        return new Response(stream, response);
      }
      if (half) await sleep(half);
      if (turn && !turn.prompt) turn.returned++;
      if (
        mode === 'sse' &&
        ((!marks.turns.length && path === '/api/v1/probe') ||
          (path === '/api/v1/receiver/lease' && request.method === 'DELETE'))
      )
        marks.idle.resolve();
      return response;
    },
  };
}

async function setup({ root, url }, { principal, token }) {
  const profile = join(root, 'profile.json');
  const state = profile + '.automation';
  const host = join(root, 'fixture');
  const runner = join(state, 'runner.json');
  await installNativeHost(host);
  await writeState(profile, { url, token: token.token, principal_id: principal.id });
  await writeState(runner, {
    mode: 'native',
    argv: [host],
    result_protocol: 'hermes',
    cwd: root,
    timeout_seconds: 10,
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner, delivery_mode: 'native' });
  return {
    HOME: root,
    OPENRELAY_CONFIG: profile,
    HOST: 'hermes',
    RESPONSE: 'Answer',
    TRACE_FILE: join(root, 'trace'),
  };
}

// Wait for an armed long poll or a completed SSE check. Neither the previous
// turn's cleanup nor a burst of closely spaced events belongs in an idle sample.
async function idle({ marks, watch, env, mode, app }) {
  await Promise.race([
    mode === 'sse' ? Promise.all([marks.ready.promise, marks.idle.promise]) : marks.idle.promise,
    watch.then(() => {
      throw Error('Listener stopped before receiving');
    }),
    sleep(10000, null, { ref: false }).then(() => {
      throw Error('Listener did not become ready');
    }),
  ]);
  // Wait beyond the 128 ms SSE burst window. The ready frame can request
  // a second mailbox probe before the first one has released its lock.
  await sleep(150);
  if (mode === 'sse') {
    const lock = join(env.OPENRELAY_CONFIG + '.automation', 'lock.json');
    const deadline = Date.now() + 5000;
    while (await readState(lock)) {
      assert.ok(Date.now() < deadline, 'Listener check did not finish');
      await sleep(10);
    }
  }
  assert.equal(app.agentEvents.waiting, mode === 'sse' ? 0 : 1);
  assert.equal(app.database.prepare('SELECT 1 FROM receiver_leases').get(), undefined);
  marks.idle = Promise.withResolvers();
}

async function measure(trial, count = 1) {
  const { app, call, owner, principal, marks } = trial;
  const start = marks.turns.length;
  const inputs = [];
  for (let i = 0; i < count; i++) {
    const { message } = await call(
      '/messages',
      owner.access_key,
      { to: [principal.id], type: 'text', content: 'Question ' + (start + i) },
      { send: true },
    );
    inputs.push(message);
  }
  await idle(trial);
  const replies = app.database
    .prepare('SELECT id,reply_to FROM messages WHERE sender_id=? ORDER BY seq')
    .all(principal.id);
  assert.equal(replies.length, start + count);
  for (const [i, message] of inputs.entries()) {
    const row = app.database
      .prepare(`SELECT d.acked_at, d.settled, w.reply_id FROM deliveries d
        JOIN delivery_turns w USING (message_seq, recipient_id)
        WHERE d.message_seq=? AND d.recipient_id=?`)
      .get(message.seq, principal.id);
    assert.ok(row?.acked_at && row.reply_id);
    assert.equal(row.settled, 0);
    assert.equal(replies[start + i].id, row.reply_id);
    assert.equal(replies[start + i].reply_to, message.id);
    const { input, prompt, reply } = marks.turns[start + i];
    assert.ok(input < prompt && prompt < reply);
    if (i > 0) {
      const previous = marks.turns[start + i - 1];
      assert.ok(input < previous.reply, 'follow-up already pending');
      assert.ok(previous.reply < prompt, 'same conversation answered in order');
    }
  }
  return marks.turns.slice(start);
}

function observe(t, { app, marks, mode, principal }) {
  // signalMessage calls notify synchronously after each message commit,
  // before the waiting receiver or SSE clients can react to it.
  const hub = app.agentEvents;
  const notify = hub.notify.bind(hub);
  t.mock.method(hub, 'notify', (recipients) => {
    if (recipients.includes(principal.id))
      marks.turns.push({ input: performance.now(), requests: 0, returned: 0 });
    else marks.turns[marks.completed++].reply = performance.now();
    return notify(recipients);
  });
  const request = NativePeer.prototype.request;
  t.mock.method(NativePeer.prototype, 'request', function (method, ...args) {
    if (method === 'session/prompt') marks.turns[marks.completed].prompt = performance.now();
    return request.call(this, method, ...args);
  });
  if (mode === 'waiting') {
    const wait = hub.wait.bind(hub);
    t.mock.method(hub, 'wait', (...args) => {
      const pending = wait(...args);
      if (
        marks.completed === marks.turns.length &&
        !app.database
          .prepare('SELECT 1 FROM deliveries WHERE recipient_id=? AND acked_at IS NULL')
          .get(principal.id)
      )
        marks.idle.resolve();
      return pending;
    });
  }
}

async function bench(t, mode, rtt) {
  const marks = {
    ready: Promise.withResolvers(),
    idle: Promise.withResolvers(),
    turns: [],
    completed: 0,
  };
  const fixture = await deliveryFixture(t, {
    handler: network(mode, rtt / 2, marks),
    autoStart: false,
  });
  const { sqlite } = fixture.app.database.prepare('SELECT sqlite_version() AS sqlite').get();
  const agent = await fixture.call('/agents', fixture.owner.access_key, { name: 'Reporter' });
  marks.authorization = 'Bearer ' + agent.token.token;
  const env = await setup(fixture, agent);
  const trial = { ...fixture, mode, marks, env, principal: agent.principal };
  observe(t, trial);
  const watch = automation(['watch'], { env, cli: resolve('cli/openrelay.mjs') });
  let burst;
  try {
    await idle({ ...trial, watch });
    for (let i = 0; i <= samples; i++) await measure({ ...trial, watch });
    burst = await measure({ ...trial, watch }, samples + 1);
  } finally {
    // Deliver the normal shutdown notification inside this standalone benchmark.
    process.emit('SIGTERM');
    await watch;
  }
  const events = (await readFile(env.TRACE_FILE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((e) => e.method === 'session/prompt').length, 2 * (samples + 1));
  assert.equal(events.filter((e) => e.method === 'session/new').length, 1);
  assert.equal(new Set(events.map((e) => e.pid)).size, 1);
  const [cold, ...warm] = marks.turns.slice(0, samples + 1);
  const median = (field) => medianMs(warm.map((row) => row[field] - row.input));
  const gap = (field) => medianMs(burst.slice(1).map((row, i) => row[field] - burst[i].reply));
  t.diagnostic(
    JSON.stringify({
      node: process.version,
      sqlite,
      mode,
      rtt,
      samples,
      cold_prompt_ms: +(cold.prompt - cold.input).toFixed(3),
      cold_reply_ms: +(cold.reply - cold.input).toFixed(3),
      requests_before_prompt: medianMs(warm.map((row) => row.requests)),
      round_trips_before_prompt: medianMs(warm.map((row) => row.returned)),
      prompt_ms: median('prompt'),
      reply_ms: median('reply'),
      burst_prompt_ms: gap('prompt'),
      burst_reply_ms: gap('reply'),
    }),
  );
}

for (const rtt of [0, 80])
  for (const mode of ['sse', 'waiting'])
    test(`Warm native replies via ${mode} at ${rtt} ms RTT`, (t) => bench(t, mode, rtt));

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { once } from 'node:events';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { conversationTurns, runRelayAgent } from '../../../examples/shared/relay-agent.mjs';
import { handleEchoMessage } from '../../../examples/echo-bot/index.mjs';
import { createAnthropicHandler } from '../../../examples/anthropic-bot/index.mjs';
import { createOpenAiHandler } from '../../../examples/openai-compatible-bot/index.mjs';
import { fixtureApi, jsonInit } from '../../helpers/http.mjs';
import { nativeServer } from '../../helpers/native-server.mjs';

async function waitFor(check, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail('Timed out waiting for ' + label);
}

test('a starter with a saved profile rejects mixed credentials before fetching and checks its identity before listening', async (t) => {
  const profile = join(await tempDirectory(t, 'relay-starter-'), 'config.json');
  const url = 'https://workspace.example.test';
  const token = 'fictional-agent-key';
  await writeFile(profile, JSON.stringify({ url, token, principal_id: 'agt_echo' }));
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = { OPENRELAY_CONFIG: profile, OPENRELAY_URL: 'https://other.example.test' };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path) => {
    requests.push(path);
    return Response.json({ principal: { id: 'agt_other', kind: 'agent' } });
  });
  const listeners = () => ['SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name));
  const before = listeners();
  const run = () => runRelayAgent({ onMessage: handleEchoMessage, log() {} });
  await assert.rejects(run(), /conflict/i);
  process.env.OPENRELAY_URL = url + '/';
  process.env.OPENRELAY_TOKEN = 'other-key';
  await assert.rejects(run(), /conflict/i);
  assert.deepEqual(requests, []);
  process.env.OPENRELAY_TOKEN = token;
  await assert.rejects(run(), /identity/i);
  assert.deepEqual(requests, [url + '/api/v1/me']);
  assert.deepEqual(listeners(), before);
});

async function workspace(t) {
  const { url, secret } = await nativeServer(t);
  const api = fixtureApi(url);
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: secret });
  const agent = (name) => api('/agents', owner.access_key, { name });
  const send = async (key, message) =>
    (await api('/messages', key, { type: 'text', ...message })).message;
  const statuses = async () => (await api('/agents/receiving', owner.access_key)).items;
  const receiving = async (id) => (await statuses()).find((item) => item.id === id);
  const connected = (id) =>
    waitFor(async () => (await receiving(id)).event_stream?.connected, 'live stream');
  const handled = (...ids) =>
    waitFor(async () => {
      const agents = await statuses();
      return ids.every((id) => agents.find((item) => item.id === id)?.pending_count === 0);
    }, 'every ACK');
  return { url, api, owner, agent, send, receiving, connected, handled };
}

/** Starts a bot and stops it before the server closes. */
function start(t, url, bot, onMessage, options = {}) {
  const controller = new AbortController(),
    logs = [];
  const running = runRelayAgent({
    url,
    token: bot.token.token,
    onMessage,
    signal: controller.signal,
    log: (line) => logs.push(line),
    ...options,
  });
  const stop = async () => {
    controller.abort();
    await running;
  };
  t.after(stop);
  return { logs, stop };
}

/** A stand-in model API that records each request. */
async function modelServer(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      path: request.url,
      headers: request.headers,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    const answer = typeof respond === 'function' ? respond(requests.length) : respond;
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(answer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { requests, url: 'http://127.0.0.1:' + server.address().port };
}

test('the echo bot answers a DM and a channel mention over the live stream, then ACKs both', async (t) => {
  const { url, api, owner, agent, send, receiving, connected, handled } = await workspace(t);
  const echo = await agent('Echo');
  const { stop } = start(t, url, echo, handleEchoMessage);
  await connected(echo.principal.id);

  const reply = (path) =>
    waitFor(
      async () =>
        (await api(path, owner.access_key)).items.find((m) => m.sender_id === echo.principal.id),
      'reply',
    );
  const dm = await send(owner.access_key, { to: [echo.principal.id], content: 'Hello' });
  assert.equal(
    (await reply('/threads/' + dm.thread_id)).content,
    'Echo received from Owner: Hello',
  );
  const post = await send(owner.access_key, {
    thread_id: 'thr_team',
    content: '@Echo status',
    mentions: [echo.principal.id],
  });
  const answer = await reply('/topics/' + post.id);
  assert.equal(answer.topic_root_id, post.id);
  assert.equal(answer.content, 'Echo received from Owner: @Echo status');
  await handled(echo.principal.id);
  await stop();
  await waitFor(
    async () => (await receiving(echo.principal.id)).event_stream.connected === false,
    'disconnect',
  );
});

test('starter bots can react without posting a reply and require an explicit Anthropic model', async (t) => {
  assert.throws(() => createAnthropicHandler({ apiKey: 'test-key', model: '' }), /ANTHROPIC_MODEL/);
  const { url, api, owner, agent, send, connected, handled } = await workspace(t);
  const reactor = await agent('Reactor');
  start(t, url, reactor, async (_message, { react }) => {
    await react('👍');
    return null;
  });
  await connected(reactor.principal.id);
  const dm = await send(owner.access_key, {
    to: [reactor.principal.id],
    content: 'Quick thumbs up?',
  });
  await handled(reactor.principal.id);
  const { reactions } = await api(`/messages/${dm.id}/reactions`, owner.access_key);
  assert.equal(reactions.find((r) => r.emoji === '👍')?.count, 1);
  const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
  assert.equal(items.length, 1);
});

test('model bots send the conversation and current personal instructions', async (t) => {
  const { url, owner, agent, send, connected, handled } = await workspace(t);
  const claude = await agent('Claude'),
    gpt = await agent('GPT');
  const instruct = async (instructions, expected_version) => {
    const response = await fetch(
      url + `/api/v1/agents/${claude.principal.id}/instructions`,
      jsonInit({
        key: owner.access_key,
        method: 'PUT',
        body: { instructions, voice: 'Dry wit.', expected_version },
      }),
    );
    assert.equal(response.status, 200);
  };
  await instruct('Focus on pricing.', 0);
  const anthropic = await modelServer(t, {
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: 'Noted.' },
    ],
  });
  const openai = await modelServer(t, { choices: [{ message: { content: 'Agreed.' } }] });
  start(
    t,
    url,
    claude,
    createAnthropicHandler({ baseUrl: anthropic.url, apiKey: 'test-key', model: 'test-claude' }),
  );
  start(t, url, gpt, createOpenAiHandler({ baseUrl: openai.url + '/v1/', model: 'test-gpt' }));
  await connected(claude.principal.id);
  await connected(gpt.principal.id);

  await send(owner.access_key, { to: [claude.principal.id], content: 'The budget is 40.' });
  await handled(claude.principal.id);
  // A running bot picks up edited instructions on its next wake.
  await instruct('Focus on delivery.', 1);
  await send(owner.access_key, { to: [claude.principal.id], content: 'What is the budget?' });
  await handled(claude.principal.id);
  const [first, second] = anthropic.requests;
  assert.equal(first.path, '/v1/messages');
  assert.equal(first.headers['x-api-key'], 'test-key');
  assert.match(first.body.system, /Focus on pricing\.[\s\S]*Dry wit\./);
  assert.match(second.body.system, /Focus on delivery\./);
  assert.doesNotMatch(second.body.system, /Focus on pricing\./);
  assert.deepEqual(second.body.messages, [
    { role: 'user', content: 'Owner: The budget is 40.' },
    { role: 'assistant', content: 'Noted.' },
    { role: 'user', content: 'Owner: What is the budget?' },
  ]);

  const root = await send(owner.access_key, {
    thread_id: 'thr_team',
    content: 'Ship on Friday?',
    mentions: [gpt.principal.id],
  });
  await handled(gpt.principal.id);
  await send(owner.access_key, {
    thread_id: 'thr_team',
    reply_to: root.id,
    content: '@GPT thoughts?',
    mentions: [gpt.principal.id],
  });
  await handled(gpt.principal.id);
  const { path, headers, body } = openai.requests.at(-1);
  assert.equal(path, '/v1/chat/completions');
  assert.equal(headers.authorization, undefined);
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.messages.slice(1), [
    { role: 'user', content: 'Owner: Ship on Friday?' },
    { role: 'assistant', content: 'Agreed.' },
    { role: 'user', content: 'Owner: @GPT thoughts?' },
  ]);
});

test('a model answer without text keeps the message pending and is retried soon', async (t) => {
  const { url, api, owner, agent, send, connected, handled } = await workspace(t);
  const handlers = {
    Claude: [
      createAnthropicHandler,
      (text) => ({ stop_reason: 'max_tokens', content: text ? [{ type: 'text', text }] : [] }),
    ],
    GPT: [createOpenAiHandler, (content) => ({ choices: [{ message: { content } }] })],
  };
  for (const [name, [create, answer]] of Object.entries(handlers)) {
    const bot = await agent(name);
    const model = await modelServer(t, (count) => answer(count > 2 ? 'Back again.' : ''));
    const handler = create({ baseUrl: model.url + '/', apiKey: 'test-key', model: 'test' });
    const { logs } = start(t, url, bot, handler, { retryMs: 20 });
    await connected(bot.principal.id);
    const dm = await send(owner.access_key, { to: [bot.principal.id], content: 'Hello' });
    await handled(bot.principal.id);
    const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
    assert.equal(items.at(-1).content, 'Back again.');
    assert.equal(logs.filter((line) => line.startsWith('Will retry')).length, 2);
    assert.doesNotMatch(model.requests[0].path, /^\/\//);
  }
});

test('a reply longer than one message is shortened between characters', async (t) => {
  const { url, api, owner, agent, send, connected, handled } = await workspace(t);
  const bot = await agent('Verbose');
  let calls = 0;
  start(t, url, bot, async () => {
    calls++;
    return 'a' + '🌿'.repeat(5000);
  });
  await connected(bot.principal.id);
  const dm = await send(owner.access_key, { to: [bot.principal.id], content: 'Go long' });
  await handled(bot.principal.id);
  const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
  assert.equal(items.at(-1).content, 'a' + '🌿'.repeat(4095));
  assert.equal(calls, 1);
});

test('the starter retries a lost claim response before running a handler exactly once', async (t) => {
  const { url, owner, agent, send, handled } = await workspace(t);
  const bot = await agent('Interrupted');
  await send(owner.access_key, { to: [bot.principal.id], content: 'Do this once' });
  let lost = false,
    answers = 0;
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const response = await request(input, init);
    if (!lost && String(input).endsWith('/receiver/claim')) {
      lost = true;
      await response.text();
      throw Error('Lost response');
    }
    return response;
  });
  start(t, url, bot, async () => 'Done ' + ++answers, { pollIntervalMs: 50 });
  await handled(bot.principal.id);
  assert.equal(lost, true);
  assert.equal(answers, 1);
});

test('a reply whose ACK was lost is kept and acknowledged on retry', async (t) => {
  const { url, api, owner, agent, send, handled } = await workspace(t);
  const bot = await agent('Retry');
  const dm = await send(owner.access_key, { to: [bot.principal.id], content: 'Once please' });
  const realFetch = globalThis.fetch;
  let dropped = 0,
    answers = 0;
  t.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input).endsWith('/inbox/ack') && !dropped++)
      return Promise.reject(new Error('connection lost'));
    return realFetch(input, init);
  });
  // A model rarely words the same answer twice.
  start(t, url, bot, async () => 'Answer ' + ++answers, { pollIntervalMs: 50 });
  await handled(bot.principal.id);
  const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
  assert.deepEqual(
    items.filter((m) => m.sender_id === bot.principal.id).map((m) => m.content),
    ['Answer 1'],
  );
  assert.equal(answers, 1, 'a lost ACK must not rerun the handler');
});

test('two bots in a DM stop instead of answering each other forever', async (t) => {
  const { url, api, owner, agent, send, connected, handled } = await workspace(t);
  const one = await agent('One'),
    two = await agent('Two');
  for (const bot of [one, two]) start(t, url, bot, async () => 'Your turn.');
  await connected(one.principal.id);
  await connected(two.principal.id);
  const dm = await send(one.token.token, { to: [two.principal.id], content: 'Hi' });
  await handled(one.principal.id, two.principal.id);
  const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
  assert.equal(items.length, 7, 'one input plus three turns per recipient');
});

test('a live wake replaces a pending retry and queued wakes survive an inbox failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const reads = [];
  t.mock.method(globalThis, 'fetch', (path, { signal }) => {
    if (path.endsWith('/me')) return Response.json({ principal: { kind: 'agent', name: 'Test' } });
    if (path.endsWith('/receiver/events')) {
      signal.addEventListener('abort', () => writer.close());
      return new Response(stream.readable);
    }
    reads.push(new URL(path).searchParams);
    if ([1, 3, 4].includes(reads.length)) throw new Error('Inbox unavailable');
    return Response.json({ items: [], has_more: false });
  });
  start(t, 'https://relay.example.test', { token: { token: 'key' } }, handleEchoMessage, {
    retryMs: 100,
  });
  const send = async (...events) => {
    await writer.write(Buffer.from(events.map((name) => 'event: ' + name + '\n\n').join('')));
    await settle();
  };
  await send('ready');
  await send('inbox');
  t.mock.timers.tick(100);
  assert.equal(reads.length, 2, 'the successful wake canceled the first retry');
  await send('inbox', 'inbox');
  assert.equal(reads.length, 4, 'one more check after the in-flight failure');
  t.mock.timers.tick(199);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(1);
  assert.equal(reads.length, 5, 'two failures doubled the retry delay');
  assert.ok(reads.every((query) => query.get('reaction_limit') === '1'));
});

async function starterStream(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connections = [];
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (path, { signal }) => {
    if (path.endsWith('/me')) return Response.json({ principal: { kind: 'agent', name: 'Test' } });
    if (path.endsWith('/receiver/events')) {
      return new Response(
        new ReadableStream({
          start(controller) {
            connections.push({ signal, send: (text) => controller.enqueue(Buffer.from(text)) });
            signal.addEventListener('abort', () => controller.close(), { once: true });
          },
        }),
      );
    }
    assert.ok(path.includes('/inbox?'));
    checks++;
    return Response.json({ items: [], has_more: false });
  });
  start(t, 'https://relay.example.test', { token: { token: 'key' } }, handleEchoMessage);
  await settle();
  return { connections, checks: () => checks };
}

test('starter handles split CRLF hints without a redundant startup check', async (t) => {
  const { connections, checks } = await starterStream(t);
  const [stream] = connections;
  stream.send('event: ready\r\ndata: {}\r\n\r');
  await settle();
  assert.equal(checks(), 0);
  stream.send('\n');
  await settle();
  assert.equal(checks(), 1);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(checks(), 1);
  stream.send('event: heartbeat\r\n\r\nevent: inbox\r\n\r\n');
  await settle();
  assert.equal(checks(), 2);
  t.mock.timers.tick(59000);
  assert.equal(stream.signal.aborted, false, 'live frames refresh the idle timeout');
});

test('starter checks a silent connection at startup and reconnects after missing heartbeats', async (t) => {
  const { connections, checks } = await starterStream(t);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(checks(), 1);
  t.mock.timers.tick(59000);
  await settle();
  assert.ok(connections[0].signal.aborted);
  assert.equal(checks(), 2, 'reconcile missed work before reconnecting');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(connections.length, 2);
  connections[1].send('event: ready\n\n');
  await settle();
  assert.equal(checks(), 3);
});

test('a stream the server keeps closing backs off between attempts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = createServer((request, response) => {
    if (request.url === '/api/v1/me')
      return response.end(JSON.stringify({ principal: { id: 'a', name: 'A', kind: 'agent' } }));
    return response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const requests = t.mock.method(globalThis, 'fetch');
  const streams = () =>
    requests.mock.calls.filter(({ arguments: [path] }) => path.endsWith('/receiver/events')).length;
  const { logs } = start(t, url, { token: { token: 'key' } }, async () => null, { retryMs: 100 });
  for (const [i, wait] of [100, 200, 400].entries()) {
    await waitFor(
      () => logs.filter((line) => line.startsWith('Wake stream ended')).length === i + 1,
      'stream disconnect',
    );
    t.mock.timers.tick(wait - 1);
    await settle();
    assert.equal(streams(), i + 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(streams(), i + 2);
  }
});

test('conversation turns alternate, start with a user and name other speakers', () => {
  const message = (sender_id, sender_name, content) => ({ sender_id, sender_name, content });
  assert.deepEqual(
    conversationTurns(
      [
        message('me', 'Me', 'earlier'),
        message('a', 'Ana', 'one'),
        message('b', 'Bo', { url: 'x' }),
        message('me', 'Me', 'two'),
        message('a', 'Ana', 'three'),
      ],
      'me',
    ),
    [
      { role: 'user', content: 'Ana: one\nBo: {"url":"x"}' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'Ana: three' },
    ],
  );
});

test('three echo agents including a duplicate receiver exhaust one topic budget and stop', async (t) => {
  const f = await workspace(t);
  const bots = await Promise.all(['North', 'East', 'South'].map((name) => f.agent(name)));
  const counts = new Map(),
    inputs = new Set();
  for (const bot of [...bots, bots[0]]) {
    const id = bot.principal.id;
    start(
      t,
      f.url,
      bot,
      async (input) => {
        const key = id + ':' + input.id;
        if (inputs.has(key)) counts.set(id, 100);
        inputs.add(key);
        counts.set(id, (counts.get(id) ?? 0) + 1);
        await delay(10);
        return 'Checking in';
      },
      { retryMs: 25 },
    );
  }
  await Promise.all(bots.map((bot) => f.connected(bot.principal.id)));
  const question = await f.send(f.owner.access_key, { thread_id: 'thr_team', content: 'Ready?' });
  await waitFor(() => counts.size === 3, 'every agent answers');
  await f.handled(...bots.map((bot) => bot.principal.id));
  assert.deepEqual([...counts.values()], [3, 3, 3]);
  assert.equal((await f.api('/topics/' + question.id, f.owner.access_key)).items.length, 9);
  await f.send(f.owner.access_key, {
    thread_id: 'thr_team',
    reply_to: question.id,
    content: 'One more question',
  });
  await waitFor(
    () => [...counts.values()].every((n) => n > 3),
    'new human input opens a new budget',
  );
});

for (const kind of ['DM', 'Team thread']) {
  test(`starter history ends at the queued input in a ${kind}`, async (t) => {
    const { url, owner, agent, send, handled } = await workspace(t);
    const bot = await agent('Archivist');
    const id = bot.principal.id;
    const target = kind === 'DM' ? { to: [id] } : { thread_id: 'thr_team', mentions: [id] };
    const root = await send(owner.access_key, { ...target, content: 'Note 1' });
    // Queue more than a page before connecting. Note 2 must still be visible to Note 3.
    for (let i = 2; i <= 13; i++) {
      await send(owner.access_key, {
        ...target,
        ...(kind === 'DM' ? {} : { reply_to: root.id }),
        content: 'Note ' + i,
      });
    }
    const seen = [];
    start(t, url, bot, async (message, { turns }) => {
      if (message.content === 'Note 3') seen.push(turns);
      return null;
    });
    await handled(id);
    assert.deepEqual(seen, [
      [{ role: 'user', content: 'Owner: Note 1\nOwner: Note 2\nOwner: Note 3' }],
    ]);
  });
}

for (const [label, invalid] of [
  ['whitespace', ' \n\t '],
  ['zero-width text', '\u200B'],
  ['text visible only beyond the byte limit', '\u200B'.repeat(5462) + 'x'],
]) {
  for (const [name, create, wrap] of [
    ['Claude', createAnthropicHandler, (text) => ({ content: [{ type: 'text', text }] })],
    ['GPT', createOpenAiHandler, (content) => ({ choices: [{ message: { content } }] })],
  ]) {
    test(`${name} starter retries ${label} before acknowledging the request`, async (t) => {
      const { url, api, owner, agent, send, handled } = await workspace(t);
      const bot = await agent(name);
      const model = await modelServer(t, (n) => wrap(n === 1 ? invalid : 'Recovered'));
      const handler = create({ baseUrl: model.url, apiKey: 'fixture', model: 'fixture' });
      const dm = await send(owner.access_key, { to: [bot.principal.id], content: 'Hello' });
      start(t, url, bot, handler, { retryMs: 20 });
      await handled(bot.principal.id);
      const { items } = await api('/threads/' + dm.thread_id, owner.access_key);
      assert.equal(model.requests.length, 2);
      assert.deepEqual(
        items.map((item) => item.content),
        ['Hello', 'Recovered'],
      );
    });
  }
}

test('an uncertain custom handler is neither acknowledged nor run again', async (t) => {
  const { url, owner, agent, send, receiving } = await workspace(t);
  const bot = await agent('Tool');
  await send(owner.access_key, { to: [bot.principal.id], content: 'Apply once' });
  let calls = 0;
  const { logs } = start(
    t,
    url,
    bot,
    async () => {
      calls++;
      throw new Error('Lost the tool response');
    },
    { retryMs: 20 },
  );
  await waitFor(
    () => logs.some((line) => line.includes('Reconcile outstanding delivery')),
    'claim held',
  );
  assert.equal(calls, 1);
  assert.equal((await receiving(bot.principal.id)).pending_count, 1);
});

test('a provider refusal is a visible response and does not retry the model', async (t) => {
  const model = await modelServer(t, () => ({ stop_reason: 'refusal', content: [] }));
  const handler = createAnthropicHandler({
    baseUrl: model.url,
    apiKey: 'fixture',
    model: 'fixture',
  });
  const reply = await handler({}, { system: 'Test', turns: [], setStatus: async () => {} });
  assert.equal(reply, 'I can’t help with that request.');
  assert.equal(model.requests.length, 1);
});

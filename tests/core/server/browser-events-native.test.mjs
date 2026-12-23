import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { worker } from '../../helpers/worker.mjs';
import { createApplication } from '../../../server/app.mjs';
import { BrowserEventsService } from '../../../server/browser-events.mjs';

const origin = 'http://127.0.0.1';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-browser-events-'));
  const setup = 'openrelay-browser-events-fixture-secret';
  const app = await createApplication({
    worker,
    databasePath: join(directory, 'store.sqlite'),
    setupSecret: setup,
    publicUrl: origin,
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
    wakeOptions: { autoStart: false },
    eventsOptions: { autoStart: false },
    browserEventsOptions: options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = origin + ':' + app.server.address().port;
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function request(
    path,
    { key, cookie, body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {},
  ) {
    return fetch(base + '/api/v1' + path, {
      method,
      headers: {
        Origin: origin,
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
  }
  async function api(path, options) {
    const response = await request(path, options);
    assert.ok(response.ok, path + ': ' + response.status);
    return response.json();
  }
  const owner = await api('/setup', { body: { name: 'Owner', setup_secret: setup } });
  const agent = await api('/agents', { key: owner.access_key, body: { name: 'Muse' } });
  const peer = await api('/agents', { key: owner.access_key, body: { name: 'Grok' } });
  const session = await request('/session', { body: { access_key: owner.access_key } });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  await api('/team', { cookie });
  async function stream() {
    const abort = new AbortController();
    const response = await fetch(
      base + '/api/v1/browser/events?expected_principal_id=' + owner.principal.id,
      { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' }, signal: abort.signal },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const reader = response.body.getReader(),
      events = [],
      waiting = new Set();
    const finished = (async () => {
      let text = '';
      try {
        while (true) {
          const value = await reader.read();
          if (value.done) break;
          text += new TextDecoder().decode(value.value);
          let end;
          while ((end = text.indexOf('\n\n')) >= 0) {
            const block = text.slice(0, end);
            text = text.slice(end + 2);
            const event = {
              type: /^event: (.*)$/m.exec(block)?.[1],
              data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] || 'null'),
            };
            events.push(event);
            for (const wake of waiting) wake();
          }
        }
      } catch {
        /* Explicit abort and server shutdown terminate the connection. */
      }
    })();
    async function next(type) {
      const deadline = Date.now() + 5000;
      while (!events.some((event) => event.type === type)) {
        assert.ok(Date.now() < deadline, 'Expected SSE event: ' + type);
        await new Promise((resolve) => {
          const wake = () => {
              clearTimeout(timer);
              waiting.delete(wake);
              resolve();
            },
            timer = setTimeout(wake, 50);
          waiting.add(wake);
        });
      }
      return events.splice(
        events.findIndex((event) => event.type === type),
        1,
      )[0];
    }
    t.after(() => abort.abort());
    assert.deepEqual(await next('ready'), { type: 'ready', data: {} });
    return { events, next, abort, finished };
  }
  return { app, api, request, base, owner, agent, peer, cookie, stream };
}

test('native SSE accepts only a matching human cookie and same-origin request', async (t) => {
  const f = await fixture(t);
  for (const options of [
    {},
    { key: f.owner.access_key },
    { key: f.agent.token.token },
    { key: f.cookie.slice('ag_session='.length) },
    { cookie: f.cookie, headers: { Origin: 'https://foreign.test' } },
    { cookie: f.cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } },
  ]) {
    const response = await f.request('/browser/events', options);
    assert.ok([401, 403].includes(response.status));
    await response.body.cancel();
  }
  await expectStatus(
    409,
    f.request('/browser/events?expected_principal_id=other', { cookie: f.cookie }),
  );
  await expectStatus(
    400,
    f.request('/browser/events?expected_principal_id=a&expected_principal_id=b', {
      cookie: f.cookie,
    }),
  );
  const stream = await f.stream();
  assert.equal(f.app.browsers.clients.size, 1);
  stream.abort.abort();
  await stream.finished;
  for (let attempt = 0; attempt < 50 && f.app.browsers.clients.size; attempt++) await delay(5);
  assert.equal(f.app.browsers.clients.size, 0, 'disconnect cancels its native subscription');
});

test('native invalidations cover messages, reactions, agent receipts and human reads without exposing content or polling idle reads', async (t) => {
  const f = await fixture(t),
    stream = await f.stream();
  const root = (
    await f.api('/messages', {
      key: f.agent.token.token,
      body: { thread_id: 'thr_team', type: 'text', content: 'Private message body' },
    })
  ).message;
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
  await f.api('/messages/' + root.id + '/reactions', {
    key: f.peer.token.token,
    method: 'PUT',
    body: { emoji: '👍' },
  });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
  await f.api('/messages/' + root.id, { key: f.peer.token.token });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
  await f.api('/browser/read', { cookie: f.cookie, body: { message_ids: [root.id] } });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
  for (let index = 0; index < 3; index++) {
    await f.api('/browser/changes', { cookie: f.cookie });
    await f.api('/browser/notifications', { cookie: f.cookie });
    await f.api('/threads/thr_team', { cookie: f.cookie });
    await f.api('/messages/' + root.id, { key: f.peer.token.token });
  }
  await delay(100);
  assert.deepEqual(
    stream.events,
    [],
    'unchanged browser reads and repeated agent retrieval do not feed back into invalidations',
  );
});

test('native streams recheck revoked sessions and expire idle sessions on their heartbeat', async (t) => {
  const f = await fixture(t, { heartbeatMs: 40 }),
    stream = await f.stream();
  await f.api('/session', { cookie: f.cookie, method: 'DELETE' });
  assert.deepEqual(await stream.next('unauthorized'), { type: 'unauthorized', data: {} });
  await stream.finished;
  assert.equal(f.app.browsers.clients.size, 0);
  const g = await fixture(t, { heartbeatMs: 40 }),
    idle = await g.stream();
  g.app.database
    .prepare("UPDATE tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE kind='session'")
    .run();
  assert.deepEqual(await idle.next('unauthorized'), { type: 'unauthorized', data: {} });
  await idle.finished;
});

test('MCP sends and profile updates invalidate browsers through the same native transport', async (t) => {
  const f = await fixture(t),
    stream = await f.stream();
  const response = await fetch(f.base + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + f.agent.token.token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'send_message',
        arguments: {
          thread_id: 'thr_team',
          content: 'A message sent through MCP',
          idempotency_key: 'native-stream-mcp-send',
        },
      },
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.result.isError ?? false, false);
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
  await f.api('/principals/' + f.agent.principal.id, {
    key: f.owner.access_key,
    method: 'PATCH',
    body: { name: 'Muse updated' },
  });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} });
});

test('an agent picking up a request and then replying each invalidate browsers and the working read', async (t) => {
  const f = await fixture(t),
    stream = await f.stream();
  const working = async () =>
    (await f.api('/browser/working', { cookie: f.cookie })).threads.map((thread) => [
      thread.thread_id,
      thread.agents.map((agent) => agent.name),
    ]);
  const changes = () => f.api('/browser/changes', { cookie: f.cookie });
  // Each step starts from a quiet stream, so the change that follows is its own.
  const quiet = async () => {
    await delay(60);
    stream.events.splice(0);
  };
  const asked = (
    await f.api('/messages', {
      key: f.owner.access_key,
      body: { thread_id: 'thr_team', type: 'text', content: 'Muse, Grok: thoughts?' },
    })
  ).message;
  await stream.next('change');
  assert.deepEqual(await working(), []);
  const before = await changes();
  await quiet();
  await f.api('/inbox', { key: f.agent.token.token });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} }, 'pickup');
  assert.deepEqual(await working(), [['thr_team', ['Muse']]]);
  const picked = await changes();
  assert.ok(Number(picked.reads) > Number(before.reads), 'a pickup advances the reads cursor');
  // A pickup over MCP is the same first retrieval.
  await quiet();
  const mcp = await fetch(f.base + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + f.peer.token.token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'check_inbox', arguments: {} },
    }),
  });
  assert.equal((await mcp.json()).result.isError ?? false, false);
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} }, 'MCP pickup');
  assert.deepEqual(await working(), [['thr_team', ['Muse', 'Grok']]]);
  await quiet();
  await f.api('/messages', {
    key: f.agent.token.token,
    body: { thread_id: 'thr_team', type: 'text', content: 'Here it is', reply_to: asked.id },
  });
  assert.deepEqual(await stream.next('change'), { type: 'change', data: {} }, 'reply');
  assert.deepEqual(await working(), [['thr_team', ['Grok']]]);
  assert.ok(Number((await changes()).messages) > Number(picked.messages));
  // Reading who is working feeds nothing back into the stream.
  await quiet();
  for (let index = 0; index < 3; index++) await working();
  await delay(100);
  assert.deepEqual(stream.events, []);
});

test('native shutdown closes open event streams before waiting for HTTP handlers and storage', async (t) => {
  const f = await fixture(t),
    stream = await f.stream();
  await Promise.race([
    f.app.close(),
    delay(1000).then(() => {
      throw new Error('SSE blocked graceful shutdown');
    }),
  ]);
  await stream.finished;
  assert.equal(f.app.browsers.clients.size, 0);
  assert.throws(() => f.app.database.prepare('SELECT 1').get(), /database is not open/);
});

test('browser event service coalesces bursts, shares session validation and bounds slow consumers', async (t) => {
  const service = new BrowserEventsService({ debounceMs: 1000, queueSize: 2, maxPerPrincipal: 2 });
  t.after(() => service.close());
  let validations = 0;
  const authorize = async () => {
    validations++;
    return true;
  };
  const first = await service.connect('owner', 'session', authorize),
    second = await service.connect('owner', 'session', authorize);
  await expectStatus(429, service.connect('owner', 'session', authorize));
  const a = first.body.getReader(),
    b = second.body.getReader();
  await a.read();
  await b.read();
  validations = 0;
  service.invalidate();
  service.invalidate();
  service.invalidate();
  await service.flush();
  assert.equal(validations, 1, 'tabs sharing a token need one auth lookup per broadcast');
  assert.match(new TextDecoder().decode((await a.read()).value), /event: change/);
  assert.match(new TextDecoder().decode((await b.read()).value), /event: change/);
  for (let index = 0; index < 3; index++) {
    service.invalidate();
    await service.flush();
  }
  assert.equal(service.clients.size, 0, 'a non-draining stream has a bounded queue and is closed');
  await a.cancel();
  await b.cancel();
});

test('an invalidation arriving during authorization is delivered after the in-flight broadcast', async (t) => {
  const service = new BrowserEventsService({ debounceMs: 1000 });
  let release,
    block = false,
    entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(async () => {
    release();
    await service.close();
  });
  const response = await service.connect('owner', 'session', async () => {
    if (block) {
      block = false;
      entered();
      await gate;
    }
    return true;
  });
  const reader = response.body.getReader();
  await reader.read();
  block = true;
  service.invalidate();
  const flushing = service.flush();
  await started;
  service.invalidate();
  release();
  await flushing;
  for (let index = 0; index < 2; index++)
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: change/);
  await reader.cancel();
});

test('the first change is fast and bursts share a fixed deadline that cannot starve', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const service = new BrowserEventsService();
  t.after(() => service.close());
  let checks = 0;
  const session = await service.connect('owner', 'session', async () => {
    checks++;
    return true;
  });
  const reader = session.body.getReader();
  await reader.read();
  checks = 0;
  service.invalidate();
  t.mock.timers.tick(7);
  assert.equal(checks, 0);
  t.mock.timers.tick(1);
  await service.pending;
  assert.equal(checks, 1);
  for (let i = 0; i < 8; i++) {
    service.invalidate();
    assert.equal(checks, 1);
    t.mock.timers.tick(8);
  }
  await service.pending;
  assert.equal(checks, 2);
  t.mock.timers.tick(200);
  assert.equal(checks, 2, 'no refresh after a quiet burst');
  service.invalidate();
  t.mock.timers.tick(8);
  await service.pending;
  assert.equal(checks, 3, 'fast delivery returns after an idle period');
  await reader.cancel();
});

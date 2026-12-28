import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { text as textOf } from 'node:stream/consumers';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { nativeApplication, nativeServer } from '../../helpers/native-server.mjs';

async function fixture(t, handler) {
  const { app } = await nativeApplication(t, { handler, autoStart: false });
  return app;
}

test('server stops listening before draining callbacks and closes storage only after requests finish', async (t) => {
  const { promise: started, resolve: entered } = Promise.withResolvers();
  const { promise: pendingRequest, resolve: releaseRequest } = Promise.withResolvers();
  const { promise: pendingEvents, resolve: releaseEvents } = Promise.withResolvers();
  t.after(() => {
    releaseRequest();
    releaseEvents();
  });
  const app = await fixture(t, {
    async fetch(_request, env) {
      entered();
      await pendingRequest;
      return Response.json(env.DB.prepare('SELECT 1 AS available').get() ?? null);
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const pendingResponse = fetch(`http://127.0.0.1:${app.server.address().port}/in-flight`).then(
    (response) => response.json(),
  );
  await started;
  // Hold callback cleanup to expose the interval between stopping timers and
  // finishing shutdown, without relying on a live network timeout.
  const closeEvents = app.events.close.bind(app.events);
  app.events.close = async () => {
    await closeEvents();
    await pendingEvents;
  };
  const cutoff = t.mock.method(app.server, 'closeAllConnections');
  let closed = false;
  const closing = app.close().then(() => {
    closed = true;
  });
  assert.equal(app.server.listening, false, 'Shutdown must stop accepting work immediately');
  assert.equal(closed, false);
  releaseEvents();
  await nextTurn();
  assert.equal(closed, false, 'The active HTTP request still needs its database');
  releaseRequest();
  assert.deepEqual(await pendingResponse, { available: 1 });
  await closing;
  assert.equal(cutoff.mock.callCount(), 0, 'An idle keep-alive must not need the cutoff');
  await app.close();
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

async function pendingGet(t, server, path) {
  const accepted = once(server, 'request');
  const socket = connect(server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write(`GET /${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
  const [, response] = await accepted;
  return { socket, response };
}

test('a full SSE queue releases the stalled socket and its slot without waiting for drain', async (t) => {
  const stream = Promise.withResolvers();
  const { app } = await nativeServer(t, {
    autoStart: false,
    handler: { fetch: () => stream.promise },
    agentEventsOptions: { queueSize: 2, maxPerPrincipal: 1 },
  });
  const { response } = await pendingGet(t, app.server, 'events');
  // Hold back drain after the ready frame, independent of OS socket buffer sizes.
  const ready = Promise.withResolvers();
  const write = response.write.bind(response);
  t.mock.method(response, 'write', (...args) => {
    write(...args);
    ready.resolve();
    return false;
  });
  const hub = app.agentEvents;
  const open = () => hub.connect('recipient', 'fixture', () => true);
  stream.resolve(await open());
  await ready.promise;
  for (let i = 0; i < 3; i++) {
    assert.equal(hub.connectionCount('recipient'), 1);
    hub.notify(['recipient']);
    await hub.flush();
    await nextTurn();
  }
  assert.equal(hub.connectionCount('recipient'), 0);
  assert.ok(response.destroyed, 'the HTTP pipeline must also release the stalled connection');
  const replacement = await open();
  assert.equal(replacement.status, 200);
  await replacement.body.cancel();
});

test('shutdown flushes a pipelined reply after the rest of its request body arrives', async (t) => {
  const first = Promise.withResolvers();
  t.after(first.resolve);
  const { app } = await nativeServer(t, {
    autoStart: false,
    handler: {
      async fetch(req) {
        await first.promise;
        return new Response(req.method === 'GET' ? 'first' : await req.text());
      },
    },
  });
  const { socket } = await pendingGet(t, app.server, 'first');
  const accepted = once(app.server, 'request');
  socket.write('POST /second HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\n\r\nsec');
  await accepted;
  const cutoff = t.mock.method(app.server, 'closeAllConnections');
  const closing = app.close();
  first.resolve();
  await once(socket, 'readable');
  socket.write('ond');
  const replies = await textOf(socket);
  await closing;
  assert.match(
    replies,
    /^HTTP\/1\.1 200 [\s\S]*\r\n\r\nfirstHTTP\/1\.1 200 [\s\S]*\r\n\r\nsecond$/,
  );
  assert.equal(cutoff.mock.callCount(), 0);
});

for (const outcome of ['already buffered', 'finishes', 'disconnects']) {
  test(`shutdown drains an idle peer and a slow reply (${outcome})`, async (t) => {
    const slow = Promise.withResolvers();
    const fast = Promise.withResolvers();
    t.after(() => {
      slow.resolve();
      fast.resolve();
    });
    const { app } = await nativeServer(t, {
      autoStart: false,
      handler: { fetch: (req) => (req.url.endsWith('/slow') ? slow.promise : fast.promise) },
    });
    const reader = await pendingGet(t, app.server, 'slow');
    const peer = await pendingGet(t, app.server, 'fast');
    const cutoff = t.mock.method(app.server, 'closeAllConnections');
    // Hold end()'s final write in Node regardless of the platform's TCP buffer.
    const socket = reader.response.socket;
    const buffered = Promise.withResolvers();
    const held = t.mock.method(socket, 'uncork', buffered.resolve);
    const bufferReply = async () => {
      slow.resolve(new Response('slow reply'));
      await buffered.promise;
      assert.ok(reader.response.writableEnded && !reader.response.writableFinished);
    };
    if (outcome === 'already buffered') await bufferReply();
    const closing = app.close();
    if (outcome !== 'already buffered') await bufferReply();
    fast.resolve(new Response('done'));
    await once(peer.response, 'close');
    held.mock.restore();
    if (outcome === 'disconnects') reader.socket.destroy();
    else {
      socket.uncork();
      assert.match(await textOf(reader.socket), /\r\n\r\nslow reply$/);
    }
    assert.match(await textOf(peer.socket), /\r\n\r\ndone$/);
    await closing;
    assert.equal(cutoff.mock.callCount(), 0);
  });
}

test('closing before listen or more than once still releases the database', async (t) => {
  const app = await fixture(t, { fetch: () => Response.json({ ok: true }) });
  await Promise.all([app.close(), app.close()]);
  await app.close();
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

test('shutdown waits for a disconnected client handler before closing its database', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const { promise: started, resolve: entered } = Promise.withResolvers();
  const { promise: pendingRequest, resolve: releaseRequest } = Promise.withResolvers();
  const { promise: result, resolve: handled } = Promise.withResolvers();
  t.after(() => releaseRequest());
  const app = await fixture(t, {
    async fetch(_request, env) {
      env.onMessageRead();
      env.onMessageRead();
      entered();
      await pendingRequest;
      try {
        const value = env.DB.prepare('SELECT 1 AS available').get() ?? null;
        handled(value);
        return Response.json(value);
      } catch (error) {
        handled({ error: error.message });
        throw error;
      }
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const disconnected = new Promise((resolveDisconnected) => {
    app.server.once('connection', (socket) => socket.once('close', resolveDisconnected));
  });
  const abort = new AbortController();
  const response = fetch(`http://127.0.0.1:${app.server.address().port}/disconnected`, {
    signal: abort.signal,
  });
  const rejected = assert.rejects(response, { name: 'AbortError' });
  await started;
  abort.abort();
  await rejected;
  await disconnected;
  let closed = false;
  const closing = app.close().then(() => {
    closed = true;
  });
  await nextTurn();
  assert.equal(
    closed,
    false,
    'Socket closure must not release storage used by the asynchronous handler',
  );
  releaseRequest();
  assert.deepEqual({ ...(await result) }, { available: 1 });
  assert.deepEqual(
    warnings.mock.calls.map((call) => JSON.parse(call.arguments[0]).code),
    ['response_aborted_after_read'],
  );
  await closing;
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

test('HTTP error handling returns a safe response for non-Error throws and invalid status values', async (t) => {
  const app = await fixture(t, {
    fetch(request) {
      if (new URL(request.url).pathname === '/null') throw null;
      throw { status: 1000, message: 'Private internal failure details' };
    },
  });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  for (const path of ['/null', '/invalid-status']) {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}${path}`, {
      signal: AbortSignal.timeout(1000),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: {
        code: 'server_error',
        message: 'Server is unavailable.',
        request_id: response.headers.get('X-Request-Id'),
      },
    });
  }
});

test('waitUntil work does not delay HTTP responses and drains before storage closes', async (t) => {
  let release, queried;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const app = await fixture(t, {
    fetch(_request, env, ctx) {
      ctx.waitUntil(
        (async () => {
          await gate;
          queried = env.DB.prepare('SELECT 1 AS available').get() ?? null;
          // A background callback can register a final child while being drained.
          ctx.waitUntil(
            Promise.resolve().then(() => env.DB.prepare('SELECT 2 AS available').get() ?? null),
          );
        })(),
      );
      return Response.json({ accepted: true });
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/push`, {
    signal: AbortSignal.timeout(1000),
  });
  assert.deepEqual(
    await response.json(),
    { accepted: true },
    'provider work is still held behind the gate',
  );
  assert.equal(queried, undefined);
  let closed = false;
  const closing = app.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  release();
  await closing;
  assert.deepEqual({ ...queried }, { available: 1 });
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

test(
  'incomplete requests keep the full three-second grace while an idle peer closes',
  { timeout: 10000 },
  async (t) => {
    const release = Promise.withResolvers();
    t.after(release.resolve);
    const { app } = await nativeServer(t, {
      autoStart: false,
      handler: { fetch: () => release.promise },
    });
    const { port } = app.server.address();
    const peer = await pendingGet(t, app.server, 'ready');
    const accepted = once(app.server, 'request');
    for (const sent of [
      '',
      'GET / HTTP/1.1\r\nHost: x',
      'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\nhalf',
    ]) {
      const socket = connect(port, '127.0.0.1');
      t.after(() => socket.destroy());
      socket.on('error', () => {});
      await once(socket, 'connect');
      socket.write(sent);
    }
    const [upload] = await accepted;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cutoff = t.mock.method(app.server, 'closeAllConnections');
    const closing = app.close();
    release.resolve(new Response('ready'));
    assert.match(await textOf(peer.socket), /\r\n\r\nready$/);
    t.mock.timers.tick(2999);
    assert.equal(cutoff.mock.callCount(), 0);
    assert.equal(upload.socket.destroyed, false);
    t.mock.timers.tick(1);
    assert.equal(cutoff.mock.callCount(), 1);
    await closing;
    assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
  },
);

test('errors the host answers itself keep the API error shape', async (t) => {
  const app = await fixture(t, { fetch: () => Response.json({ ok: true }) });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const { port } = app.server.address();
  const ask = (options, body) =>
    new Promise((resolve, reject) => {
      const outgoing = request({ port, host: '127.0.0.1', path: '/', ...options }, async (reply) =>
        resolve({ reply, error: JSON.parse(await textOf(reply)).error }),
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  for (const [options, body, status, code] of [
    [{ method: 'TRACE' }, undefined, 405, 'method_not_allowed'],
    [{ path: '//x' }, undefined, 400, 'invalid_request'],
    [{ method: 'POST' }, 'x'.repeat(65537), 413, 'body_too_large'],
  ]) {
    const { reply, error } = await ask(options, body);
    assert.equal(reply.statusCode, status);
    assert.equal(error.code, code);
    assert.equal(error.request_id, reply.headers['x-request-id']);
    assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { text as textOf } from 'node:stream/consumers';
import { nativeApplication } from '../../helpers/native-server.mjs';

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
  let closed = false;
  const closing = app.close().then(() => {
    closed = true;
  });
  assert.equal(app.server.listening, false, 'Shutdown must stop accepting work immediately');
  assert.equal(closed, false);
  releaseEvents();
  await new Promise((resolveTurn) => setImmediate(resolveTurn));
  assert.equal(closed, false, 'The active HTTP request still needs its database');
  releaseRequest();
  assert.deepEqual(await pendingResponse, { available: 1 });
  await closing;
  await app.close();
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

test('closing before listen or more than once still releases the database', async (t) => {
  const app = await fixture(t, { fetch: () => Response.json({ ok: true }) });
  await Promise.all([app.close(), app.close()]);
  await app.close();
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

test('shutdown waits for a disconnected client handler before closing its database', async (t) => {
  const { promise: started, resolve: entered } = Promise.withResolvers();
  const { promise: pendingRequest, resolve: releaseRequest } = Promise.withResolvers();
  const { promise: result, resolve: handled } = Promise.withResolvers();
  t.after(() => releaseRequest());
  const app = await fixture(t, {
    async fetch(_request, env) {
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
  await new Promise((resolveTurn) => setImmediate(resolveTurn));
  assert.equal(
    closed,
    false,
    'Socket closure must not release storage used by the asynchronous handler',
  );
  releaseRequest();
  assert.deepEqual({ ...(await result) }, { available: 1 });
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

test('a connection that never finishes its request does not hold up a stop', async (t) => {
  const app = await fixture(t, { fetch: () => Response.json({ ok: true }) });
  await new Promise((resolveListen) => app.server.listen(0, '127.0.0.1', resolveListen));
  const { port } = app.server.address();
  for (const sent of [
    '',
    'GET / HTTP/1.1\r\nHost: x',
    'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\nhalf',
  ]) {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(sent);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 6000);
  assert.throws(() => app.database.prepare('SELECT 1').get(), /database is not open/);
});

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

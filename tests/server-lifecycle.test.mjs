import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApplication } from '../server/app.mjs';

async function fixture(t, worker) {
  const directory = await mkdtemp(join(tmpdir(), 'apc-server-lifecycle-'));
  const app = await createApplication({
    worker,
    databasePath: join(directory, 'store.sqlite'),
    setupSecret: 'server-lifecycle-fixture-setup-secret',
    publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
    eventsOptions: { autoStart: false },
    wakeOptions: { autoStart: false },
  });
  t.after(async () => {
    app.server.closeAllConnections();
    try {
      await app.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return app;
}

test('server stops listening before draining callbacks and closes storage only after requests finish', async (t) => {
  let entered, releaseRequest, releaseEvents;
  const started = new Promise((resolveStarted) => {
    entered = resolveStarted;
  });
  const pendingRequest = new Promise((resolveRequest) => {
    releaseRequest = resolveRequest;
  });
  const pendingEvents = new Promise((resolveEvents) => {
    releaseEvents = resolveEvents;
  });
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
  let entered, releaseRequest, handled;
  const started = new Promise((resolveStarted) => {
    entered = resolveStarted;
  });
  const pendingRequest = new Promise((resolveRequest) => {
    releaseRequest = resolveRequest;
  });
  const result = new Promise((resolveHandled) => {
    handled = resolveHandled;
  });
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
      error: { code: 'server_error', message: 'Server is unavailable.' },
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

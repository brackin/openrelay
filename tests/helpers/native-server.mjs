import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createApplication } from '../../server/app.mjs';
import { requestJSON } from '../../scripts/client-transport.mjs';
import { jsonInit } from './http.mjs';
import { worker } from './worker.mjs';

// Lifecycle tests also need to close an app before it starts listening.
export async function nativeApplication(
  t,
  {
    publicUrl = 'http://127.0.0.1',
    handler = worker,
    assetsDirectory = resolve('public'),
    autoStart = true,
    browserEventsOptions,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-client-'));
  const secret = 'openrelay-local-fixture-' + crypto.randomUUID();
  let app;
  t.after(async () => {
    try {
      app?.server.closeAllConnections();
      await app?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  app = await createApplication({
    worker: handler,
    databasePath: join(root, 'db.sqlite'),
    setupSecret: secret,
    publicUrl,
    assetsDirectory,
    wakeOptions: { autoStart },
    eventsOptions: { autoStart },
    browserEventsOptions,
    migrationsDirectory: resolve('migrations'),
  });
  return { root, app, secret };
}

export async function nativeServer(t, { port = 0, ...options } = {}) {
  const { root, app, secret } = await nativeApplication(t, options);
  app.server.listen(port, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port;
  return { root, app, url, secret };
}

export async function deliveryFixture(t) {
  const { root, app, url, secret } = await nativeServer(t);
  const call = (path, token, body, extra = {}) =>
    requestJSON(url + '/api/v1' + path, { token, method: body ? 'POST' : 'GET', body, ...extra });
  const owner = await call('/setup', null, { name: 'Owner', setup_secret: secret });
  return { root, app, url, call, owner };
}

export async function cliFixture(t, options) {
  const { root, app, url, secret } = await nativeServer(t, options);
  async function api(path, key, body, method) {
    const r = await fetch(url + '/api/v1' + path, jsonInit({ key, body, method }));
    assert.ok(r.ok, path + ' ' + r.status);
    return r.json();
  }

  const owner = await api('/setup', null, { name: 'Owner', setup_secret: secret });
  return { root, app, url, api, owner };
}

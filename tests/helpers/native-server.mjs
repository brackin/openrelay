import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createApplication } from '../../server/app.mjs';
import { requestJSON } from '../../scripts/client-transport.mjs';
import { worker } from './worker.mjs';

// Disposable SQLite server for tests that exercise a real client over the loopback interface.
export async function nativeServer(t, { publicUrl = 'http://127.0.0.1', handler = worker } = {}) {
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
    assetsDirectory: resolve('public'),
    migrationsDirectory: resolve('migrations'),
  });
  app.server.listen(0, '127.0.0.1');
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
  async function api(path, token, body, method = body ? 'POST' : 'GET') {
    const r = await fetch(url + '/api/v1' + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(r.ok, path + ' ' + r.status);
    return r.json();
  }

  const owner = await api('/setup', null, { name: 'Owner', setup_secret: secret });
  return { root, app, url, api, owner };
}

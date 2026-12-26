import { expectStatusFor, jsonRequest } from './http.mjs';
import { worker } from './worker.mjs';
import { openDatabase, migrate } from '../../server/sqlite.mjs';

export const setup = 'local-test-setup-secret-with-32-bytes';
export const origin = 'https://openrelay.test';

// Start without an owner. The default key may rotate during the suite.
export function setupApi(ownerKey = () => null) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  const env = {
    DB: db,
    SETUP_SECRET: setup,
    ASSETS: { fetch: async () => new Response('static assets') },
  };
  function call(path, { key = ownerKey(), body, method, idempotency, cookie, extra = {} } = {}) {
    return jsonRequest(worker, env, origin + '/api/v1' + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      key,
      body,
      headers: {
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...extra,
      },
    });
  }

  return { db, call, expectCall: expectStatusFor(call) };
}

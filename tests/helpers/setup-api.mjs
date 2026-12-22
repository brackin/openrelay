import { worker } from './worker.mjs';
import { openDatabase, migrate } from '../../server/sqlite.mjs';

export const setup = 'local-test-setup-secret-with-32-bytes';
export const origin = 'https://openrelay.test';

// Start without an owner. The default key may rotate during the suite.
export function setupApi(ownerKey) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  const app = (url, options) =>
    worker.fetch(new Request(url, options), {
      DB: db,
      SETUP_SECRET: setup,
      ASSETS: { fetch: async () => new Response('static assets') },
    });
  async function call(
    path,
    { method = 'GET', key = ownerKey(), body, idempotency, cookie, extra = {} } = {},
  ) {
    const response = await app(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }

  return { db, call };
}

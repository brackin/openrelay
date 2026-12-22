import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { worker } from './helpers/worker.mjs';
import { openDatabase, migrate } from '../server/sqlite.mjs';

// Owner-issued Agent invitations: a single-use link binds and activates exactly one device.
let app, db, ownerKey, ownerId, dots;
const setup = 'local-test-setup-secret-with-32-bytes';
const origin = 'https://openrelay.test';
async function call(path, { method = 'GET', key = ownerKey, body } = {}) {
  const response = await app(`${origin}/api/v1${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}
const tokenHash = async (token) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
const proof = () => 'agt_' + crypto.randomUUID().replaceAll('-', '');
const invite = async (body) => (await call('/pairings', { method: 'POST', body })).data;

before(async () => {
  db = openDatabase(':memory:');
  app = (url, options) =>
    worker.fetch(new Request(url, options), {
      DB: db,
      SETUP_SECRET: setup,
      ASSETS: { fetch: async () => new Response('static assets') },
    });
  migrate(db, 'migrations');
});
after(() => {
  db?.close();
});

test('only the owner creates invitations, and the approval routes are gone', async () => {
  const initialized = await call('/setup', {
    method: 'POST',
    key: null,
    body: { name: 'Operator', setup_secret: setup },
  });
  ownerId = initialized.data.principal.id;
  ownerKey = initialized.data.access_key;
  const id = (await call('/agents', { method: 'POST', body: { name: 'Dots' } })).data.principal.id;
  dots = {
    id,
    key: (
      await call('/tokens', { method: 'POST', body: { principal_id: id, label: 'Dots device' } })
    ).data.token.token,
  };
  assert.equal(
    (await call('/pairings', { method: 'POST', key: dots.key, body: { name: 'Peer' } })).status,
    403,
  );
  const created = await invite({ name: 'Muse phone', avatar: 'preset:muse' });
  assert.equal(created.principal.kind, 'agent');
  assert.equal(created.principal.active, 0);
  assert.equal(created.principal.avatar, 'preset:muse');
  assert.equal(created.name_required, false);
  assert.equal(created.token, undefined, 'no bearer material is issued with an invitation');
  assert.match(created.pairing.url, /^https:\/\/openrelay\.test\/#agent-invite=agp_[0-9a-f]+$/);
  assert.ok(Date.parse(created.pairing.expires_at) > Date.now() + 23 * 3600000);
  // The old CLI's invite list, approve and reject routes, and the old join flow's approval check,
  // are unknown paths.
  for (const path of [
    '/pairings',
    `/pairings/${created.pairing.id}/approve`,
    `/pairings/${created.pairing.id}/reject`,
    `/pairings/${created.pairing.id}/check`,
  ]) {
    const refused = await call(path, {
      method: path === '/pairings' ? 'GET' : 'POST',
      body: path === '/pairings' ? undefined : {},
    });
    assert.equal(refused.status, 404, path);
    assert.equal(refused.data.error.code, 'not_found', path);
  }
});

test('resolve exposes only public invitation facts and never binds the invitation', async () => {
  const { pairing, principal } = await invite({ name: 'Resolver' });
  const resolved = await call('/pairings/resolve', {
    method: 'POST',
    key: null,
    body: { code: pairing.code },
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(Object.keys(resolved.data).sort(), [
    'invitation',
    'name_required',
    'owner_id',
    'principal',
  ]);
  assert.deepEqual(Object.keys(resolved.data.invitation).sort(), ['expires_at', 'id', 'status']);
  assert.deepEqual(Object.keys(resolved.data.principal).sort(), ['id', 'kind', 'name']);
  assert.equal(resolved.data.invitation.status, 'invited');
  assert.equal(resolved.data.principal.id, principal.id);
  assert.equal(resolved.data.owner_id, ownerId);
  assert.ok(!/code_hash|token_hash|token_id|bearer/.test(JSON.stringify(resolved.data)));
  assert.equal(
    (await call('/pairings/resolve', { method: 'POST', key: null, body: { code: 'agp_wrong' } }))
      .status,
    410,
  );
  assert.equal(
    (await call('/pairings/resolve', { method: 'POST', key: null, body: { code: pairing.code } }))
      .status,
    200,
    'resolving is read-only',
  );
});

test('an invitation connects one device immediately and keeps access after it expires', async () => {
  const { pairing } = await invite({ name: 'Instant peer' });
  const device = proof(),
    hash = await tokenHash(device);
  const raced = await Promise.all(
    [hash, '7'.repeat(64)].map((token_hash) =>
      call('/pairings/request', {
        method: 'POST',
        key: null,
        body: { code: pairing.code, token_hash },
      }),
    ),
  );
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 410]);
  const accepted = raced.find((r) => r.status === 200);
  assert.equal(accepted.data.pairing.status, 'approved');
  assert.equal(accepted.data.owner_id, ownerId);
  const row =
    db
      .prepare('SELECT token_hash, token_id, principal_id FROM pairings WHERE id = ?')
      .get(pairing.id) ?? null;
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE principal_id = ?').get(row.principal_id).n,
    1,
  );
  assert.equal(
    (await call('/pairings/resolve', { method: 'POST', key: null, body: { code: pairing.code } }))
      .status,
    410,
  );
  if (row.token_hash === hash) {
    assert.equal((await call('/me', { key: device })).data.principal.id, row.principal_id);
    const retry = await call('/pairings/request', {
      method: 'POST',
      key: null,
      body: { code: pairing.code, token_hash: hash },
    });
    assert.equal(retry.status, 200, 'the bound device may retry');
    assert.equal(retry.data.token_id, row.token_id);
    db.prepare('UPDATE pairings SET expires_at = ? WHERE id = ?').run(
      '2000-01-01T00:00:00Z',
      pairing.id,
    );
    assert.equal(
      (await call('/me', { key: device })).status,
      200,
      'saved access is not tied to invitation expiry',
    );
  }
  // Retrying a used proof must not undo a later owner revocation.
  assert.equal(
    (await call(`/principals/${row.principal_id}`, { method: 'PATCH', body: { active: false } }))
      .status,
    200,
  );
  await call('/pairings/request', {
    method: 'POST',
    key: null,
    body: { code: pairing.code, token_hash: row.token_hash },
  });
  assert.equal(
    db.prepare('SELECT active FROM principals WHERE id = ?').get(row.principal_id).active,
    0,
  );
  assert.notEqual(
    db.prepare('SELECT revoked_at FROM tokens WHERE id = ?').get(row.token_id).revoked_at,
    null,
  );
});

test('invitation requests survive lost responses without exposing links or creating duplicates', async () => {
  const request_id = crypto.randomUUID();
  const path = '/pairings/status/' + request_id;
  assert.equal((await call(path)).status, 404);
  const body = { name: 'Workshop', request_id };
  const created = await invite(body);
  const principal_id = created.principal.id;
  assert.equal((await call('/pairings', { method: 'POST', body })).status, 409);
  assert.deepEqual((await call(path)).data, { principal_id, status: 'invited' });
  assert.equal((await call(path, { key: dots.key })).status, 403);
  assert.equal((await call(path, { key: null })).status, 401);
  const replacement = crypto.randomUUID();
  await invite({ principal_id, replace_pending: true, request_id: replacement });
  assert.deepEqual((await call(path)).data, { principal_id, status: 'rejected' });
  db.prepare("UPDATE pairings SET expires_at='2000-01-01T00:00:00Z' WHERE request_id=?").run(
    replacement,
  );
  assert.deepEqual((await call('/pairings/status/' + replacement)).data, {
    principal_id,
    status: 'expired',
  });
  assert.equal(
    (await call('/pairings', { method: 'POST', body: { request_id: 'bad' } })).status,
    400,
  );
});

test('expiry and disabling the target close an unused invitation', async () => {
  const expiring = (await invite({ name: 'Expiring' })).pairing;
  db.prepare('UPDATE pairings SET expires_at = ? WHERE id = ?').run(
    '2000-01-01T00:00:00Z',
    expiring.id,
  );
  assert.equal(
    (await call('/pairings/resolve', { method: 'POST', key: null, body: { code: expiring.code } }))
      .status,
    410,
  );
  assert.equal(
    (
      await call('/pairings/request', {
        method: 'POST',
        key: null,
        body: { code: expiring.code, token_hash: await tokenHash(proof()) },
      })
    ).status,
    410,
  );
  const reconnect = (await invite({ principal_id: dots.id })).pairing;
  assert.equal(
    (await call(`/principals/${dots.id}`, { method: 'PATCH', body: { active: false } })).status,
    200,
  );
  assert.equal(
    db.prepare('SELECT status AS s FROM pairings WHERE id = ?').get(reconnect.id).s,
    'rejected',
  );
  assert.equal(
    (
      await call('/pairings/request', {
        method: 'POST',
        key: null,
        body: { code: reconnect.code, token_hash: await tokenHash(proof()) },
      })
    ).status,
    410,
  );
});

test('new agent defaults use whole names and preserve explicit choices across creation paths', async () => {
  for (const [body, expected] of [
    [{ name: ' Dot ' }, 'preset:dots'],
    [{ name: 'Dots' }, 'preset:dots'],
    [{ name: 'gRoK   Bot' }, 'preset:grok'],
    [{ name: 'Grok' }, 'preset:grok'],
    [{ name: 'GrokBot' }, 'preset:grok'],
    [{ name: 'MUSE' }, 'preset:muse'],
    [{ name: 'Dotty' }, null],
    [{ name: 'Muse research' }, null],
    [{ name: 'Atlas' }, null],
    [{ name: 'Dot', avatar: null }, null],
    [{ name: 'Muse', avatar: 'preset:dots' }, 'preset:dots'],
  ]) {
    assert.equal((await invite(body)).principal.avatar, expected, body.name);
    const { data } = await call('/agents', { method: 'POST', body });
    assert.equal(data.principal.avatar, expected, body.name);
  }
});

test('invitation creation respects the instance principal cap', async () => {
  const count = db.prepare('SELECT COUNT(*) AS n FROM principals').get().n;
  for (let n = 0; n < 200 - count; n++)
    db.prepare("INSERT INTO principals(id, name, kind) VALUES (?, ?, 'agent')").run(
      `cap_${n}`,
      `Capacity ${n}`,
    );
  const refused = await call('/pairings', { method: 'POST', body: { name: 'Over cap' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'principal_limit');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM principals').get().n, 200);
});

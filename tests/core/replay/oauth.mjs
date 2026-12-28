import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { conversationFixture, origin, worker } from '../../helpers/conversation-api.mjs';
import { jsonRequest } from '../../helpers/http.mjs';

const redirect_uri = 'https://oauth-app.example.test/return';
const code_verifier = 'v'.repeat(64);

function register(f, headers, name = 'Test app') {
  return jsonRequest(worker, f.env, origin + '/oauth/register', {
    headers,
    method: 'POST',
    body: { client_name: name, redirect_uris: [redirect_uri] },
  });
}

async function client(t) {
  const f = await conversationFixture(t, { onlyOwner: true });
  const result = await register(f);
  assert.equal(result.status, 201);
  const { client_id } = result.data;
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  });
  async function authorize() {
    const response = await worker.fetch(new Request(origin + '/oauth/authorize?' + query), f.env);
    assert.equal(response.status, 302);
    const id = new URL(response.headers.get('Location')).searchParams.get('request');
    assert.ok(id);
    return id;
  }
  async function approval() {
    const request_id = await authorize();
    const headers = { Cookie: await f.session(), Origin: origin };
    return () =>
      f.call('/mcp/oauth/approve', {
        key: null,
        headers,
        body: { request_id, name: 'Research' },
      });
  }
  async function post(path, fields) {
    const body = new URLSearchParams({ client_id, ...fields });
    const res = await worker.fetch(new Request(origin + path, { method: 'POST', body }), f.env);
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }
  async function exchange() {
    const approve = await approval();
    const grant = await approve();
    assert.equal(grant.status, 200);
    const code = new URL(grant.data.redirect_url).searchParams.get('code');
    return () =>
      post('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri, code_verifier });
  }
  const refresh = (refresh_token) =>
    post('/oauth/token', { grant_type: 'refresh_token', refresh_token });
  const revoke = (token) => post('/oauth/revoke', { token });
  return { db: f.db, authorize, approval, exchange, refresh, revoke };
}

function oneGrant(results) {
  const [winner, loser] = results.sort((a, b) => a.status - b.status);
  assert.equal(winner.status, 200);
  assert.ok(winner.data.access_token && winner.data.refresh_token);
  assert.equal(loser.status, 400);
  assert.equal(loser.data.error, 'invalid_grant');
  assert.ok(!loser.data.access_token && !loser.data.refresh_token);
  return winner.data;
}

function checkRevoked(db) {
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants WHERE revoked_at IS NOT NULL').get().n,
    1,
  );
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM tokens WHERE principal_id <> 'owner' AND revoked_at IS NULL",
      )
      .get().n,
    0,
  );
}

export const cases = {
  'POST /oauth/register': async (t, twice) => {
    const f = await conversationFixture(t, { onlyOwner: true });
    const headers = { 'Idempotency-Key': crypto.randomUUID() };
    const preflight = await worker.fetch(
      new Request(origin + '/oauth/register', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://oauth-app.example.test',
          'Access-Control-Request-Headers': 'Idempotency-Key',
        },
      }),
      f.env,
    );
    const [a, b] = await twice(() => register(f, headers));
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_clients').get().n, 1);
    assert.deepEqual(a.data, b.data);
    const reordered = await jsonRequest(worker, f.env, origin + '/oauth/register', {
      headers,
      method: 'POST',
      body: { redirect_uris: [redirect_uri], client_name: 'Test app' },
    });
    assert.deepEqual(reordered.data, a.data);
    assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Idempotency-Key/i);
    assert.equal((await register(f, headers, 'Other app')).status, 409);
    t.mock.timers.tick(2000);
    assert.deepEqual(
      (await register(f, headers)).data,
      a.data,
      'original issue time survives a retry',
    );
    const [first, second] = await twice(() => register(f));
    assert.deepEqual([first.status, second.status], [201, 201]);
    assert.notEqual(
      first.data.client_id,
      second.data.client_id,
      'unkeyed registrations are independent',
    );
    // A throttled attempt must leave no receipt. Successful retries bypass the quota.
    for (let i = 3; i < 50; i++) assert.equal((await register(f)).status, 201);
    const limited = { 'Idempotency-Key': crypto.randomUUID() };
    assert.equal((await register(f, limited)).status, 429);
    assert.deepEqual((await register(f, headers)).data, a.data);
    t.mock.timers.tick(3600001);
    assert.equal((await register(f, limited)).status, 201);
    t.mock.timers.tick(2 * 86400000);
    const replacement = await register(f, headers);
    assert.equal(replacement.status, 201);
    assert.notEqual(
      replacement.data.client_id,
      a.data.client_id,
      'pruning removes the abandoned receipt too',
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_clients').get().n, 1);
  },
  'GET /oauth/authorize': async (t, twice) => {
    const { db, authorize } = await client(t);
    const [a, b] = await twice(authorize);
    assert.notEqual(a, b, 'each unauthenticated navigation needs its own private approval request');
    assert.equal(
      db
        .prepare(
          'SELECT COUNT(*) AS n FROM mcp_oauth_requests WHERE approved_at IS NULL AND code_hash IS NULL',
        )
        .get().n,
      2,
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 0);
  },
  'POST /mcp/oauth/approve': async (t, twice) => {
    const { db, approval } = await client(t);
    const [winner, loser] = (await twice(await approval())).sort((a, b) => a.status - b.status);
    assert.equal(winner.status, 200);
    assert.ok(new URL(winner.data.redirect_url).searchParams.get('code'));
    assert.equal(loser.status, 410);
    assert.equal(loser.data.error, 'expired_request');
    assert.equal(loser.data.redirect_url, undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").get().n, 1);
  },
  'POST /oauth/token': async (t, twice) => {
    const { db, exchange, refresh } = await client(t);
    const issued = oneGrant(await twice(await exchange()));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_refresh').get().n, 1);
    // Refresh reuse revokes the whole grant, including the winner's new tokens.
    const rotated = oneGrant(await twice(() => refresh(issued.refresh_token)));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_refresh').get().n, 2);
    checkRevoked(db);
    assert.equal((await refresh(rotated.refresh_token)).status, 400);
  },
  'POST /oauth/revoke': async (t, twice) => {
    const { db, exchange, revoke, refresh } = await client(t);
    const redeem = await exchange();
    const grant = await redeem();
    assert.equal(grant.status, 200);
    const changes = () => db.prepare('SELECT total_changes() n').get().n;
    const before = changes();
    for (const result of await twice(() => revoke(grant.data.refresh_token))) {
      assert.equal(result.status, 200);
      assert.equal(result.data, null);
    }
    assert.equal(changes() - before, 3, 'one grant, parent and access token revoked once each');
    checkRevoked(db);
    assert.equal((await refresh(grant.data.refresh_token)).status, 400);
  },
};

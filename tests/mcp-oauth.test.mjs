import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { openDatabase } from '../server/sqlite.mjs';

const origin = 'https://oauth.test',
  resource = origin + '/mcp',
  callback = 'https://app.example.test/connected?flow=mcp';
const verifier = 'a'.repeat(64);
const challenge = Buffer.from(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
).toString('base64url');
let worker, helpers, migrationSql, db, env, owner, cookie, client;
before(async () => {
  const bundle = await build({
    stdin: {
      contents:
        "export {default} from './src/index.ts'; export {validateMcpOAuthAccess} from './src/mcp-oauth-tokens.ts'; export {authenticate} from './src/security.ts';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  helpers = await import(
    'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
  );
  worker = helpers.default;
  migrationSql = await Promise.all(
    (await readdir('migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => readFile('migrations/' + f, 'utf8')),
  );
});
beforeEach(async () => {
  db = openDatabase(':memory:');
  for (const sql of migrationSql) await db.exec(sql);
  env = {
    DB: db,
    SETUP_SECRET: 'mcp-oauth-private-test-secret',
    ASSETS: { fetch: () => new Response('not found', { status: 404 }) },
  };
  owner = (
    await call('/api/v1/setup', {
      method: 'POST',
      json: { name: 'Owner', setup_secret: env.SETUP_SECRET },
    })
  ).data;
  const session = await call('/api/v1/session', {
    method: 'POST',
    json: { access_key: owner.access_key },
    headers: { Origin: origin },
  });
  cookie = session.response.headers.get('Set-Cookie').split(';')[0];
  client = (await register()).data;
});
afterEach(() => db?.close());
async function call(path, { method = 'GET', json, form, headers = {} } = {}) {
  const response = await worker.fetch(
    new Request(origin + path, {
      method,
      headers: {
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : undefined,
    }),
    env,
  );
  const raw = await response.text();
  return { response, status: response.status, data: raw ? JSON.parse(raw) : null };
}
const ownerHeaders = () => ({ Cookie: cookie, Origin: origin });
const bearer = (token) => ({ Authorization: 'Bearer ' + token });
function register(extra = {}) {
  return call('/oauth/register', {
    method: 'POST',
    json: {
      client_name: 'Test app',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      ...extra,
    },
  });
}
async function begin(extra = {}, currentClient = client) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: currentClient.client_id,
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'opaque-state',
    resource,
    scope: 'agent:chat',
    ...extra,
  });
  const result = await call('/oauth/authorize?' + query);
  return {
    ...result,
    requestId: result.response.headers.has('Location')
      ? new URL(result.response.headers.get('Location')).searchParams.get('request')
      : null,
  };
}
async function approve(requestId, identity = { name: 'Muse' }, headers = ownerHeaders()) {
  return call('/api/v1/mcp/oauth/approve', {
    method: 'POST',
    json: { request_id: requestId, ...identity },
    headers,
  });
}
async function codeGrant(identity) {
  const started = await begin();
  assert.equal(started.status, 302);
  const approved = await approve(started.requestId, identity);
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const callbackUrl = new URL(approved.data.redirect_url);
  return { requestId: started.requestId, code: callbackUrl.searchParams.get('code'), callbackUrl };
}
function exchange(code, extra = {}, currentClient = client) {
  return call('/oauth/token', {
    method: 'POST',
    form: {
      grant_type: 'authorization_code',
      client_id: currentClient.client_id,
      redirect_uri: callback,
      code,
      code_verifier: verifier,
      resource,
      ...extra,
    },
  });
}
function refresh(value, extra = {}) {
  return call('/oauth/token', {
    method: 'POST',
    form: {
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: value,
      resource,
      ...extra,
    },
  });
}
async function identity(token) {
  return helpers.authenticate(new Request(resource, { headers: bearer(token) }), env);
}
async function validate(token, target = resource) {
  const authenticated = await identity(token);
  return helpers.validateMcpOAuthAccess(
    new Request(target, { headers: bearer(token) }),
    env,
    authenticated.tokenId,
  );
}

test('discovery advertises one audience, public PKCE clients, refresh rotation, and issuer response binding', async () => {
  const metadata = await call('/.well-known/oauth-authorization-server');
  assert.equal(metadata.status, 200);
  assert.equal(metadata.data.issuer, origin);
  assert.deepEqual(metadata.data.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.data.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.data.authorization_response_iss_parameter_supported, true);
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ]) {
    const details = await call(path);
    assert.equal(details.data.resource, resource);
    assert.deepEqual(details.data.scopes_supported, ['agent:chat']);
    assert.deepEqual(details.data.bearer_methods_supported, ['header']);
  }
  const preflight = await call('/oauth/token', {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.example.test' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.response.headers.get('Access-Control-Allow-Origin'), '*');
});

test('registration validates redirect schemes and metadata, preserving exact callbacks', async () => {
  for (const uri of [
    'http://app.example.test/callback',
    'https://app.example.test/callback#',
    'https://user:pass@app.example.test/callback',
    'javascript:alert(1)',
    'file:///tmp/callback',
    'http://localhost.evil.test/callback',
  ]) {
    const result = await register({ redirect_uris: [uri] });
    assert.equal(result.status, 400, uri);
  }
  for (const uri of [
    'http://127.0.0.1:8123/callback',
    'http://localhost:8123/callback',
    'http://[::1]:8123/callback',
  ])
    assert.equal((await register({ redirect_uris: [uri] })).status, 201);
  assert.equal((await register({ token_endpoint_auth_method: 'client_secret_post' })).status, 400);
  assert.equal((await register({ response_types: ['token'] })).status, 400);
  assert.equal(
    (await begin({ redirect_uri: 'https://app.example.test/connected?flow=other' })).status,
    400,
  );
  assert.equal(
    (await begin({ redirect_uri: 'https://attacker.test/callback' })).response.headers.get(
      'Location',
    ),
    null,
  );
  assert.equal((await begin({ code_challenge_method: 'plain' })).status, 400);
  assert.equal((await begin({ code_challenge: 'too-short' })).status, 400);
  assert.equal(
    (await begin({ resource: 'https://another.test/mcp' })).data.error,
    'invalid_target',
  );
  assert.equal((await begin({ scope: 'owner' })).data.error, 'invalid_scope');
  assert.equal(
    (await call('/oauth/token?access_token=secret', { method: 'POST', form: {} })).status,
    400,
  );
  assert.equal((await call('/oauth/authorize?client_id=x&client_id=y')).status, 400);
});

test('owner consent is explicit, same-origin, session-only, and reveals no code to other identities', async () => {
  const started = await begin();
  assert.equal(started.status, 302);
  const detailsPath = '/api/v1/mcp/oauth/request?request_id=' + started.requestId;
  assert.equal((await call(detailsPath)).status, 401);
  assert.equal((await call(detailsPath, { headers: bearer(owner.access_key) })).status, 403);
  const details = await call(detailsPath, { headers: ownerHeaders() });
  assert.equal(details.status, 200);
  assert.equal(details.data.client.redirect_host, 'app.example.test');
  assert.equal(details.data.client.redirect_uri, callback);
  assert.equal(details.data.resource, resource);
  assert.equal(
    (
      await approve(
        started.requestId,
        { name: 'Muse' },
        { Cookie: cookie, Origin: 'https://attacker.test' },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await approve(
        started.requestId,
        { name: 'Muse' },
        { ...bearer(owner.access_key), Origin: origin },
      )
    ).status,
    403,
  );
  assert.equal((await approve(started.requestId, { agent_id: owner.principal.id })).status, 400);
  assert.equal(
    (await approve(started.requestId, { name: 'Muse', agent_id: owner.principal.id })).status,
    400,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM tokens').get().n,
    2,
    'no agent tokens before consent',
  );
  const approved = await approve(started.requestId);
  assert.equal(approved.status, 200);
  const returned = new URL(approved.data.redirect_url);
  assert.equal(returned.origin, 'https://app.example.test');
  assert.equal(returned.searchParams.get('flow'), 'mcp');
  assert.equal(returned.searchParams.get('state'), 'opaque-state');
  assert.equal(returned.searchParams.get('iss'), origin);
  assert.equal((await approve(started.requestId)).status, 410);
  assert.equal((await call(detailsPath, { headers: ownerHeaders() })).status, 410);
  const newAgent = db.prepare("SELECT * FROM principals WHERE name = 'Muse'").get() ?? null;
  assert.equal(newAgent.active, 1);
  assert.equal(newAgent.avatar, 'preset:muse');
});

test('MCP icon choices apply only to new identities and reject invalid presets', async () => {
  const { requestId } = await begin();
  assert.equal((await approve(requestId, { name: 'Muse', avatar: 'preset:unknown' })).status, 400);
  assert.equal((await approve(requestId, { name: 'Muse', avatar: null })).status, 200);
  const agent = db.prepare("SELECT id,avatar FROM principals WHERE name='Muse'").get();
  assert.equal(agent.avatar, null);
  await codeGrant({ agent_id: agent.id, avatar: 'preset:dots' });
  assert.equal(db.prepare('SELECT avatar FROM principals WHERE id=?').get(agent.id).avatar, null);
});

test('code exchange binds client, redirect, resource, PKCE and is consumed only once atomically', async () => {
  const { code } = await codeGrant();
  const another = (await register({ client_name: 'Another app' })).data;
  assert.equal((await exchange(code, {}, another)).status, 400);
  assert.equal(
    (await exchange(code, { redirect_uri: 'https://app.example.test/elsewhere' })).status,
    400,
  );
  assert.equal((await exchange(code, { resource: 'https://another.test/mcp' })).status, 400);
  assert.equal((await exchange(code, { code_verifier: 'b'.repeat(64) })).status, 400);
  assert.equal((await exchange(code, { code_verifier: 'short' })).status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 0);
  const attempts = await Promise.all([exchange(code), exchange(code)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 400]);
  const result = attempts.find((r) => r.status === 200);
  assert.equal(result.data.token_type, 'Bearer');
  assert.equal(result.data.scope, 'agent:chat');
  assert.equal(result.data.expires_in, 3600);
  assert.ok(result.data.refresh_token);
  assert.equal(result.response.headers.get('Cache-Control'), 'no-store');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_access').get().n, 1);
  const agentIdentity = await identity(result.data.access_token);
  assert.equal(agentIdentity.principal.kind, 'agent');
  await validate(result.data.access_token);
  await assert.rejects(
    validate(result.data.access_token, 'https://another.test/mcp'),
    (e) => e.status === 401,
  );
  assert.equal(
    (await call('/api/v1/me', { headers: bearer(result.data.access_token) })).status,
    403,
    'OAuth grant cannot be reused on generic API',
  );
  assert.equal(
    (
      await call('/api/v1/pairings', {
        method: 'POST',
        headers: bearer(result.data.access_token),
        json: { name: 'Not authorized' },
      })
    ).status,
    403,
  );
  const stored =
    JSON.stringify(db.prepare('SELECT * FROM tokens').all()) +
    JSON.stringify(db.prepare('SELECT * FROM mcp_oauth_refresh').all());
  assert.ok(!stored.includes(result.data.access_token));
  assert.ok(!stored.includes(result.data.refresh_token));
});

test('expired requests and codes, deactivated agents, and replayed approval cannot authorize', async () => {
  const started = await begin();
  db.prepare(
    "UPDATE mcp_oauth_requests SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
  ).run(started.requestId);
  assert.equal((await approve(started.requestId)).status, 410);
  const { code, requestId } = await codeGrant();
  db.prepare(
    "UPDATE mcp_oauth_requests SET code_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
  ).run(requestId);
  assert.equal((await exchange(code)).status, 400);
  const another = await codeGrant({ name: 'Grok Bot' });
  db.prepare("UPDATE principals SET active = 0 WHERE name = 'Grok Bot'").run();
  assert.equal((await exchange(another.code)).status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 0);
});

test('unused invitation identities can connect, stale invitations close, disabled prior identities stay disabled', async () => {
  const invited = await call('/api/v1/pairings', {
    method: 'POST',
    json: { name: 'Invited Muse' },
    headers: bearer(owner.access_key),
  });
  assert.equal(invited.status, 201);
  const invitedAgent = invited.data.principal;
  const started = await begin();
  const details = await call('/api/v1/mcp/oauth/request?request_id=' + started.requestId, {
    headers: ownerHeaders(),
  });
  assert.ok(details.data.agents.some((a) => a.id === invitedAgent.id && a.active === 0));
  const approved = await approve(started.requestId, { agent_id: invitedAgent.id });
  assert.equal(approved.status, 200);
  assert.equal(
    db.prepare('SELECT active FROM principals WHERE id = ?').get(invitedAgent.id).active,
    1,
  );
  assert.equal(
    db.prepare('SELECT status FROM pairings WHERE principal_id = ?').get(invitedAgent.id).status,
    'rejected',
  );
  const issued = await exchange(new URL(approved.data.redirect_url).searchParams.get('code'));
  assert.equal(issued.status, 200);
  db.prepare('UPDATE principals SET active = 0 WHERE id = ?').run(invitedAgent.id);
  const next = await begin();
  const nextDetails = await call('/api/v1/mcp/oauth/request?request_id=' + next.requestId, {
    headers: ownerHeaders(),
  });
  assert.ok(!nextDetails.data.agents.some((a) => a.id === invitedAgent.id));
  assert.equal((await approve(next.requestId, { agent_id: invitedAgent.id })).status, 400);
  await assert.rejects(identity(issued.data.access_token), (e) => e.status === 401);
  assert.equal((await refresh(issued.data.refresh_token)).status, 400);
});

test('refresh rotates access and refresh credentials; replay revokes the entire connection', async () => {
  const issued = await exchange((await codeGrant()).code);
  assert.equal(issued.status, 200);
  const rotated = await refresh(issued.data.refresh_token);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  assert.notEqual(rotated.data.access_token, issued.data.access_token);
  assert.notEqual(rotated.data.refresh_token, issued.data.refresh_token);
  await assert.rejects(identity(issued.data.access_token), (e) => e.status === 401);
  await validate(rotated.data.access_token);
  assert.equal((await refresh(issued.data.refresh_token)).status, 400);
  await assert.rejects(identity(rotated.data.access_token), (e) => e.status === 401);
  assert.equal((await refresh(rotated.data.refresh_token)).status, 400);
});

test('concurrent refresh reuse produces at most one credential set and revokes the family', async () => {
  const issued = await exchange((await codeGrant()).code);
  const results = await Promise.all([
    refresh(issued.data.refresh_token),
    refresh(issued.data.refresh_token),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  const winner = results.find((r) => r.status === 200);
  await assert.rejects(identity(winner.data.access_token), (e) => e.status === 401);
  assert.equal((await refresh(winner.data.refresh_token)).status, 400);
});

test('refresh checks binding, principal, expiration, manual access revocation, and connection-parent revocation', async () => {
  const issued = await exchange((await codeGrant()).code);
  assert.equal(
    (await refresh(issued.data.refresh_token, { client_id: 'unknown-client' })).status,
    401,
  );
  assert.equal(
    (await refresh(issued.data.refresh_token, { resource: 'https://wrong.test/mcp' })).status,
    400,
  );
  await validate(issued.data.access_token);
  const linked = await identity(issued.data.access_token);
  db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    linked.tokenId,
  );
  assert.equal(
    (await refresh(issued.data.refresh_token)).status,
    400,
    'revoking current app access prevents refresh',
  );
  const parentCase = await exchange((await codeGrant({ name: 'Parent test' })).code);
  const parentIdentity = await identity(parentCase.data.access_token);
  db.prepare(
    'UPDATE tokens SET revoked_at = ? WHERE id = (SELECT parent_id FROM tokens WHERE id = ?)',
  ).run(new Date().toISOString(), parentIdentity.tokenId);
  await assert.rejects(identity(parentCase.data.access_token), (e) => e.status === 401);
  assert.equal((await refresh(parentCase.data.refresh_token)).status, 400);
  const expiresCase = await exchange((await codeGrant({ name: 'Expiry test' })).code);
  db.prepare(
    "UPDATE mcp_oauth_refresh SET expires_at = '2000-01-01T00:00:00.000Z' WHERE used_at IS NULL",
  ).run();
  assert.equal((await refresh(expiresCase.data.refresh_token)).status, 400);
});

test('RFC 7009 revocation invalidates access and refresh without leaking unknown tokens', async () => {
  const issued = await exchange((await codeGrant()).code);
  const revoked = await call('/oauth/revoke', {
    method: 'POST',
    form: { client_id: client.client_id, token: issued.data.access_token },
  });
  assert.equal(revoked.status, 200);
  await assert.rejects(identity(issued.data.access_token), (e) => e.status === 401);
  assert.equal((await refresh(issued.data.refresh_token)).status, 400);
  assert.equal(
    (
      await call('/oauth/revoke', {
        method: 'POST',
        form: { client_id: client.client_id, token: 'unknown-token' },
      })
    ).status,
    200,
  );
});

test('registration and pending authorization quotas are enforced inside writes', async () => {
  for (let i = 1; i < 50; i++)
    assert.equal((await register({ client_name: 'Bounded app ' + i })).status, 201);
  assert.equal((await register()).status, 429);
  for (let i = 0; i < 10; i++) assert.equal((await begin()).status, 302);
  assert.equal((await begin()).status, 429);
});

test('stale abandoned registrations are reclaimed without deleting established clients or live consent', async () => {
  const issued = await exchange((await codeGrant()).code);
  assert.equal(issued.status, 200);
  const abandoned = (await register({ client_name: 'Abandoned app' })).data;
  const pendingRequest = await begin({}, abandoned);
  assert.equal(pendingRequest.status, 302);
  const staleDate = new Date(Date.now() - 2 * 86400000).toISOString();
  db.prepare('UPDATE mcp_oauth_clients SET created_at = ?').run(staleDate);
  assert.equal((await register({ client_name: 'While consent is live' })).status, 201);
  assert.ok(
    db.prepare('SELECT 1 FROM mcp_oauth_clients WHERE id = ?').get(abandoned.client_id) ?? null,
    'live consent keeps an older unused registration',
  );
  db.prepare('UPDATE mcp_oauth_requests SET expires_at = ? WHERE id = ?').run(
    staleDate,
    pendingRequest.requestId,
  );
  for (let i = 0; i < 497; i++)
    db.prepare(
      'INSERT INTO mcp_oauth_clients(id,name,redirect_uris,created_at) VALUES (?,?,?,?)',
    ).run('abandoned_' + i, 'Abandoned ' + i, JSON.stringify([callback]), staleDate);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_clients').get().n, 500);
  assert.equal((await register({ client_name: 'Recovered capacity' })).status, 201);
  assert.equal(
    db.prepare('SELECT 1 FROM mcp_oauth_clients WHERE id = ?').get(abandoned.client_id) ?? null,
    null,
  );
  assert.equal(
    db.prepare('SELECT 1 FROM mcp_oauth_requests WHERE id = ?').get(pendingRequest.requestId) ??
      null,
    null,
  );
  assert.ok(
    db.prepare('SELECT 1 FROM mcp_oauth_clients WHERE id = ?').get(client.client_id) ?? null,
    'established registration remains',
  );
  await validate(issued.data.access_token);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_clients').get().n, 3);
});

test('disabling and re-enabling an agent cannot revive an approved but unexchanged code', async () => {
  const { code, requestId } = await codeGrant();
  const { principal_id: agentId } =
    db.prepare('SELECT principal_id FROM mcp_oauth_requests WHERE id = ?').get(requestId) ?? null;
  assert.equal(
    (
      await call('/api/v1/principals/' + agentId, {
        method: 'PATCH',
        headers: bearer(owner.access_key),
        json: { active: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('/api/v1/principals/' + agentId, {
        method: 'PATCH',
        headers: bearer(owner.access_key),
        json: { active: true },
      })
    ).status,
    200,
  );
  assert.equal((await exchange(code)).status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth_grants').get().n, 0);
});

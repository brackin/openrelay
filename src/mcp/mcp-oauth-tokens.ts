// MCP OAuth tokens: PKCE code exchange, rotating refresh grants and revocation, and the checks that
// keep OAuth access keys to their grant, their audience and the MCP endpoint.
import type { Env } from '../types';
import { fail, hash, id, secret } from '../security';
import { both, exists, maybe, one, run, shape, text, num, tx, type Decoded } from '../db';
import { reply } from '../operations';
import {
  ACCESS_SECONDS,
  GRANT_SECONDS,
  SCOPE,
  bad,
  later,
  now,
  optionalParameter,
  parameter,
  publicHeaders,
  resource,
  scope,
} from './mcp-oauth-params';
import { isAuthorizationRequest } from './mcp-oauth-consent';

async function pkce(verifier: string) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
    bad('invalid_grant', 'Invalid authorization grant.');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
const GRANT_VALID = `g.revoked_at IS NULL AND g.expires_at > ? AND p.active = 1 AND p.kind = 'agent'
  AND parent.revoked_at IS NULL AND (parent.expires_at IS NULL OR parent.expires_at > ?)`;

/** OAuth access keys are deliberately usable only through the bounded MCP tool surface. */
export function rejectMcpOAuthApiAccess(env: Env, tokenId: string) {
  if (exists(env.DB, 'SELECT 1 FROM mcp_oauth_access WHERE token_id = ?', tokenId))
    fail(403, 'mcp_only_token', 'This app connection is only authorized for the MCP endpoint.');
}
/** Regular agent keys remain supported; OAuth keys must also match their grant and audience. */
export function validateMcpOAuthAccess(request: Request, env: Env, tokenId: string) {
  const linked = one(
    env.DB,
    shape({ grant_id: text }),
    'SELECT grant_id FROM mcp_oauth_access WHERE token_id = ?',
    tokenId,
  );
  if (!linked) return;
  const stamp = now();
  const valid = exists(
    env.DB,
    `SELECT 1 FROM mcp_oauth_grants g JOIN principals p ON p.id = g.principal_id
    JOIN tokens parent ON parent.id = g.parent_token_id JOIN tokens access ON access.id = ?
    WHERE g.id = ? AND g.resource = ? AND access.principal_id = g.principal_id AND access.parent_id = g.parent_token_id
    AND access.revoked_at IS NULL AND access.expires_at > ? AND ${GRANT_VALID}`,
    tokenId,
    linked.grant_id,
    new URL(request.url).origin + '/mcp',
    stamp,
    stamp,
    stamp,
  );
  if (!valid)
    fail(401, 'unauthorized', 'This app connection is expired or revoked. Connect it again.');
}
function revokeGrant(env: Env, grantId: string) {
  const stamp = now();
  tx(env.DB, () => {
    run(
      env.DB,
      'UPDATE mcp_oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
      stamp,
      grantId,
    );
    run(
      env.DB,
      `UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id IN (
      SELECT token_id FROM mcp_oauth_access WHERE grant_id = ? UNION SELECT parent_token_id FROM mcp_oauth_grants WHERE id = ?)`,
      stamp,
      grantId,
      grantId,
    );
  });
}
function tokenResponse(access: string, refresh: string, expires = ACCESS_SECONDS) {
  return reply(
    {
      access_token: access,
      token_type: 'Bearer',
      expires_in: expires,
      refresh_token: refresh,
      scope: SCOPE,
    },
    200,
    publicHeaders,
  );
}

/** The client a token request authenticates as, and the audience it asks for. */
type Client = { id: string; audience: string };
/** A grant's agent and the parent key its access tokens descend from. */
type Grant = { id: string; principal: string; parent: string };
/** When tokens are issued and when each expires. */
type Times = { created: string; accessExpires: string; refreshExpires: string };
/** A new access token for the grant, and the refresh token that rotates it. Call inside tx. */
function issueTokens(env: Env, grant: Grant, times: Times) {
  const accessId = id('tok'),
    access = secret('agt'),
    refresh = secret('mcp_refresh');
  run(
    env.DB,
    "INSERT INTO tokens(id,principal_id,hash,label,kind,parent_id,expires_at) VALUES (?,?,?,'MCP app access','access',?,?)",
    accessId,
    grant.principal,
    hash(access),
    grant.parent,
    times.accessExpires,
  );
  run(env.DB, 'INSERT INTO mcp_oauth_access(token_id,grant_id) VALUES (?,?)', accessId, grant.id);
  run(
    env.DB,
    'INSERT INTO mcp_oauth_refresh(hash,grant_id,access_token_id,expires_at,created_at) VALUES (?,?,?,?,?)',
    hash(refresh),
    grant.id,
    accessId,
    times.refreshExpires,
    times.created,
  );
  return { accessId, access, refresh };
}

const isCodeRequest = both(
  isAuthorizationRequest,
  shape({ client_name: text, agent_active: maybe(num) }),
);
/** What a code exchange presents: the code's hash, callback and PKCE challenge, for a client. */
type CodeExchange = { client: Client; codeHash: string; redirectUri: string; challenge: string };
const boundTo = (row: Decoded<typeof isCodeRequest>, exchange: CodeExchange) =>
  row.client_id === exchange.client.id &&
  row.redirect_uri === exchange.redirectUri &&
  row.resource === exchange.client.audience &&
  row.challenge === exchange.challenge;
/** The approved request a code redeems: bound to this exchange, unused and unexpired, for an active
 * agent. Every other code is refused alike. Call inside tx. */
function redeemable(env: Env, exchange: CodeExchange, stamp: string) {
  const row = one(
    env.DB,
    isCodeRequest,
    `SELECT q.*, c.name AS client_name,
      (SELECT p.active FROM principals p WHERE p.id = q.principal_id AND p.kind = 'agent') AS agent_active
      FROM mcp_oauth_requests q JOIN mcp_oauth_clients c ON c.id = q.client_id WHERE q.code_hash = ?`,
    exchange.codeHash,
  );
  if (
    row === null ||
    !boundTo(row, exchange) ||
    row.approved_at === null ||
    row.consumed_at !== null ||
    (row.code_expires_at ?? '') <= stamp ||
    row.agent_active !== 1 ||
    row.principal_id === null
  )
    bad('invalid_grant', 'Invalid authorization grant.');
  return { ...row, principal_id: row.principal_id };
}
/** A grant for the redeemed request, with its own parent key. Call inside tx. */
function createGrant(env: Env, request: ReturnType<typeof redeemable>, times: Times): Grant {
  const grant = { id: id('mcp_grant'), principal: request.principal_id, parent: id('tok') };
  run(
    env.DB,
    "INSERT INTO tokens(id,principal_id,hash,label,kind,expires_at) VALUES (?,?,?,?,'access',?)",
    grant.parent,
    grant.principal,
    hash(secret('mcp_parent')),
    'MCP connection: ' + request.client_name,
    times.refreshExpires,
  );
  run(
    env.DB,
    'INSERT INTO mcp_oauth_grants(id,client_id,principal_id,resource,parent_token_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?)',
    grant.id,
    request.client_id,
    grant.principal,
    request.resource,
    grant.parent,
    times.created,
    times.refreshExpires,
  );
  return grant;
}
async function exchangeCode(env: Env, params: URLSearchParams, client: Client) {
  const codeHash = hash(parameter(params, 'code', 100)),
    redirectUri = parameter(params, 'redirect_uri');
  const challenge = await pkce(parameter(params, 'code_verifier', 128));
  const stamp = now(),
    grantExpires = later(GRANT_SECONDS);
  const tokens = tx(env.DB, () => {
    const request = redeemable(env, { client, codeHash, redirectUri, challenge }, stamp);
    run(env.DB, 'UPDATE mcp_oauth_requests SET consumed_at = ? WHERE id = ?', stamp, request.id);
    // The grant and its parent key expire together, and its refresh tokens with them.
    const times = {
      created: stamp,
      accessExpires: later(ACCESS_SECONDS),
      refreshExpires: grantExpires,
    };
    return issueTokens(env, createGrant(env, request, times), times);
  });
  return tokenResponse(tokens.access, tokens.refresh);
}

const isRefresh = shape({
  grant_id: text,
  client_id: text,
  resource: text,
  principal_id: text,
  parent_token_id: text,
  expires_at: text,
  used_at: maybe(text),
});
/** The refresh token's grant, for this client and audience. Reusing a used token revokes the grant. */
function refreshGrant(env: Env, refreshHash: string, client: Client) {
  const row = one(
    env.DB,
    isRefresh,
    `SELECT r.*,g.client_id,g.resource,g.principal_id,g.parent_token_id FROM mcp_oauth_refresh r
    JOIN mcp_oauth_grants g ON g.id = r.grant_id WHERE r.hash = ?`,
    refreshHash,
  );
  if (!row || row.client_id !== client.id || row.resource !== client.audience)
    bad('invalid_grant', 'Invalid refresh grant.');
  if (row.used_at !== null) {
    revokeGrant(env, row.grant_id);
    bad('invalid_grant', 'Refresh token was already used. Connect the app again.');
  }
  return row;
}
function exchangeRefresh(env: Env, params: URLSearchParams, client: Client) {
  const refreshHash = hash(parameter(params, 'refresh_token', 100));
  const row = refreshGrant(env, refreshHash, client);
  const expires = Math.min(
    ACCESS_SECONDS,
    Math.floor((Date.parse(row.expires_at) - Date.now()) / 1000),
  );
  if (expires <= 0) bad('invalid_grant', 'Refresh grant expired. Connect the app again.');
  const stamp = now();
  const tokens = tx(env.DB, () => {
    if (
      !exists(
        env.DB,
        `SELECT 1 FROM mcp_oauth_refresh r JOIN mcp_oauth_grants g ON g.id = r.grant_id JOIN principals p ON p.id = g.principal_id
      JOIN tokens parent ON parent.id = g.parent_token_id JOIN tokens access ON access.id = r.access_token_id
      WHERE r.hash = ? AND r.expires_at > ? AND access.revoked_at IS NULL AND ${GRANT_VALID}`,
        refreshHash,
        stamp,
        stamp,
        stamp,
      )
    )
      bad('invalid_grant', 'Refresh grant is expired or revoked. Connect the app again.');
    run(env.DB, 'UPDATE mcp_oauth_refresh SET used_at = ? WHERE hash = ?', stamp, refreshHash);
    const grant = { id: row.grant_id, principal: row.principal_id, parent: row.parent_token_id };
    const issued = issueTokens(env, grant, {
      created: stamp,
      accessExpires: later(expires),
      refreshExpires: row.expires_at,
    });
    run(
      env.DB,
      'UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id IN (SELECT token_id FROM mcp_oauth_access WHERE grant_id = ?) AND id <> ?',
      stamp,
      row.grant_id,
      issued.accessId,
    );
    return issued;
  });
  return tokenResponse(tokens.access, tokens.refresh, expires);
}
export function token(env: Env, url: URL, params: URLSearchParams) {
  const clientId = parameter(params, 'client_id', 100);
  if (params.has('client_secret'))
    bad('invalid_client', 'This server uses public clients without client secrets.', 401);
  if (!exists(env.DB, 'SELECT 1 FROM mcp_oauth_clients WHERE id = ?', clientId))
    bad('invalid_client', 'Unknown app.', 401);
  const audience = resource(optionalParameter(params, 'resource', 2048), url.origin + '/mcp');
  scope(optionalParameter(params, 'scope', 200));
  const client = { id: clientId, audience };
  const grantType = parameter(params, 'grant_type', 50);
  if (grantType === 'authorization_code') return exchangeCode(env, params, client);
  if (grantType === 'refresh_token') return exchangeRefresh(env, params, client);
  bad('unsupported_grant_type', 'Use an authorization code or refresh token.');
}
export function revoke(env: Env, params: URLSearchParams) {
  const clientId = parameter(params, 'client_id', 100),
    tokenHash = hash(parameter(params, 'token', 100));
  const row = one(
    env.DB,
    shape({ id: text }),
    `SELECT g.id FROM mcp_oauth_grants g WHERE g.client_id = ? AND (
    EXISTS (SELECT 1 FROM mcp_oauth_refresh r WHERE r.grant_id = g.id AND r.hash = ?) OR
    EXISTS (SELECT 1 FROM mcp_oauth_access a JOIN tokens t ON t.id = a.token_id WHERE a.grant_id = g.id AND t.hash = ?))`,
    clientId,
    tokenHash,
    tokenHash,
  );
  if (row) revokeGrant(env, row.id);
  // RFC 7009 does not disclose whether an otherwise well-formed token exists.
  return reply(null, 200, publicHeaders);
}

// MCP OAuth clients and consent: public client registration, authorization requests, and the
// owner's browser approval of one agent identity for a request.
import { newAgentAvatar } from '../agents/avatar';
import { saveInitialInstructions } from '../agents/coordination';
import { rejectPendingPairings } from '../agents/pairing';
import type { Env } from '../types';
import { authenticate, fail, hash, id, loopback, owner, secret } from '../security';
import {
  both,
  count,
  exists,
  literal,
  many,
  maybe,
  one,
  parseJsonColumn,
  run,
  shape,
  text,
  num,
  tx,
} from '../db';
import { reply, type Context } from '../operations';
import { reserve } from '../write-receipts';
import {
  SCOPE,
  bad,
  later,
  now,
  optionalParameter,
  parameter,
  publicHeaders,
  resource,
  scope,
  textParam,
} from './mcp-oauth-params';

export const grantTypes = ['authorization_code', 'refresh_token'] as const;
const isGrantType = literal(...grantTypes);
function redirect(value: unknown) {
  const raw = textParam(value, 'redirect_uri', 2048);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    bad('invalid_redirect_uri', 'Use an HTTPS or local-loopback callback URL.');
  }
  const local = loopback.includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.hash ||
    raw.includes('#')
  )
    bad(
      'invalid_redirect_uri',
      'Use an HTTPS or local-loopback callback URL without a fragment or user information.',
    );
  return raw;
}
const isClient = shape({ id: text, name: text, redirect_uris: text });
const callbacks = (stored: string): unknown[] => {
  const value = parseJsonColumn(stored);
  return Array.isArray(value) ? value : [];
};
export const isAuthorizationRequest = shape({
  id: text,
  client_id: text,
  redirect_uri: text,
  resource: text,
  state: maybe(text),
  challenge: text,
  expires_at: text,
  approved_at: maybe(text),
  principal_id: maybe(text),
  code_hash: maybe(text),
  code_expires_at: maybe(text),
  consumed_at: maybe(text),
});
const ELIGIBLE = `p.archived_at IS NULL AND (p.active = 1 OR (p.active = 0
  AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.principal_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.sender_id = p.id)
  AND EXISTS (SELECT 1 FROM pairings q WHERE q.principal_id = p.id AND q.status IN ('invited','pending') AND q.expires_at > ?)))`;
export function consentOwner({ request, env }: Context) {
  const identity = authenticate(request, env);
  owner(identity.principal);
  if (identity.tokenKind !== 'session' || request.headers.has('Authorization'))
    fail(403, 'browser_session_required', 'Sign in as the owner in this browser.');
  return identity.principal;
}
/** An unapproved, unexpired authorization request, with its client's name. */
function pending(env: Env, requestId: string) {
  const row = one(
    env.DB,
    both(isAuthorizationRequest, shape({ client_name: text })),
    `SELECT q.*, c.name AS client_name FROM mcp_oauth_requests q
    JOIN mcp_oauth_clients c ON c.id = q.client_id WHERE q.id = ?`,
    requestId,
  );
  if (row === null || row.approved_at !== null || row.expires_at <= now())
    bad(
      'expired_request',
      'This connection request expired or was already approved. Start again in the app.',
      410,
    );
  return row;
}

/** The client's name, 'Agent app' unless it gives one. */
function clientName(value: unknown) {
  const name = value === undefined ? 'Agent app' : textParam(value, 'client_name', 100).trim();
  if (!name) bad('invalid_client_metadata', 'Provide a client name.');
  return name;
}
const listOf = (value: unknown, allowed: (item: unknown) => boolean) =>
  Array.isArray(value) && value.length > 0 && value.every(allowed);
/** Optional client metadata may only restate what this server supports: public clients with PKCE
 * and no secret, code and refresh grants, and code responses. Checked in this order. */
function checkClientMetadata(b: Record<string, unknown>) {
  const {
    token_endpoint_auth_method: method = 'none',
    grant_types: grants = ['authorization_code'],
    response_types: types = ['code'],
  } = b;
  const refuse = (message: string) => bad('invalid_client_metadata', message);
  if (method !== 'none') refuse('This server uses public clients with PKCE and no client secret.');
  if (!listOf(grants, isGrantType)) refuse('Unsupported grant type.');
  if (!listOf(types, (type) => type === 'code')) refuse('Only code responses are supported.');
}
/** 1–10 callback URLs, without duplicates. */
function callbackUris(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10)
    bad('invalid_redirect_uri', 'Provide 1–10 callback URLs.');
  return [...new Set(value.map(redirect))];
}
const registration = { actor: 'public', operation: 'POST /oauth/register' };

/** Anonymous registrations that never connected must not fill the permanent cap. Preserve
 * established clients and any live consent/code exchange; remove old request rows first so cleanup
 * respects their client foreign key. */
function pruneStaleClients(env: Env, stamp: string) {
  const staleClients = `SELECT c.id FROM mcp_oauth_clients c WHERE c.created_at < ?
    AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM mcp_oauth_requests q WHERE q.client_id = c.id AND (
      (q.approved_at IS NULL AND q.expires_at > ?) OR
      (q.approved_at IS NOT NULL AND q.consumed_at IS NULL AND q.code_expires_at > ?)))`;
  const staleBefore = new Date(Date.now() - 86400000).toISOString();
  tx(env.DB, () => {
    run(
      env.DB,
      `DELETE FROM mcp_oauth_requests WHERE client_id IN (${staleClients})`,
      staleBefore,
      stamp,
      stamp,
    );
    const removed = run(
      env.DB,
      `DELETE FROM mcp_oauth_clients WHERE id IN (${staleClients})`,
      staleBefore,
      stamp,
      stamp,
    );
    if (removed > 0)
      run(
        env.DB,
        `DELETE FROM write_receipts WHERE actor=? AND operation=?
         AND resource NOT IN (SELECT id FROM mcp_oauth_clients)`,
        registration.actor,
        registration.operation,
      );
  });
}
export function register(env: Env, b: Record<string, unknown>, key: string | null) {
  const name = clientName(b.client_name);
  checkClientMetadata(b);
  const uris = callbackUris(b.redirect_uris);
  const clientId = id('mcp_client'),
    stamp = now();
  pruneStaleClients(env, stamp);
  const client = tx(env.DB, () => {
    // Public clients can share metadata. Only a supplied request key links retries.
    if (key !== null) {
      const prior = reserve(env.DB, {
        ...registration,
        key,
        body: { name, uris },
        resource: clientId,
      });
      if (prior) {
        const original = one(
          env.DB,
          shape({ id: text, created_at: text }),
          'SELECT id,created_at FROM mcp_oauth_clients WHERE id=?',
          prior.resource,
        );
        if (!original)
          bad('invalid_request', 'This registration expired. Register with a new key.');
        return original;
      }
    }
    // The registration is refused beyond 500 clients or 50 new clients in an hour.
    const inserted = run(
      env.DB,
      `INSERT INTO mcp_oauth_clients(id,name,redirect_uris,created_at)
    SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM mcp_oauth_clients) < 500
    AND (SELECT COUNT(*) FROM mcp_oauth_clients WHERE created_at > ?) < 50`,
      clientId,
      name,
      JSON.stringify(uris),
      stamp,
      new Date(Date.now() - 3600000).toISOString(),
    );
    if (!inserted)
      bad('temporarily_unavailable', 'Too many app registrations. Try again later.', 429);
    return { id: clientId, created_at: stamp };
  });
  return reply(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(Date.parse(client.created_at) / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    },
    201,
    publicHeaders,
  );
}
export function authorize(env: Env, url: URL) {
  const query = url.searchParams,
    clientId = parameter(query, 'client_id', 100),
    redirectUri = parameter(query, 'redirect_uri');
  if (parameter(query, 'response_type', 30) !== 'code')
    bad('unsupported_response_type', 'Use an authorization code.');
  const client = one(env.DB, isClient, 'SELECT * FROM mcp_oauth_clients WHERE id = ?', clientId);
  if (!client || !callbacks(client.redirect_uris).includes(redirectUri))
    bad('invalid_request', 'Unknown app or callback URL.');
  const challenge = parameter(query, 'code_challenge', 128);
  if (
    parameter(query, 'code_challenge_method', 30) !== 'S256' ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge)
  )
    bad('invalid_request', 'A valid S256 PKCE challenge is required.');
  const audience = resource(optionalParameter(query, 'resource', 2048), url.origin + '/mcp');
  scope(optionalParameter(query, 'scope', 200));
  const state = optionalParameter(query, 'state', 2048) || null;
  const requestId = secret('mcp_request'),
    stamp = now();
  // Expired, unapproved browser requests carry no useful audit history and can be discarded.
  run(env.DB, 'DELETE FROM mcp_oauth_requests WHERE approved_at IS NULL AND expires_at < ?', stamp);
  const inserted = run(
    env.DB,
    `INSERT INTO mcp_oauth_requests(id,client_id,redirect_uri,resource,state,challenge,expires_at,created_at)
    SELECT ?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM mcp_oauth_requests WHERE expires_at > ? AND approved_at IS NULL) < 200
    AND (SELECT COUNT(*) FROM mcp_oauth_requests WHERE client_id = ? AND expires_at > ? AND approved_at IS NULL) < 10`,
    requestId,
    clientId,
    redirectUri,
    audience,
    state,
    challenge,
    later(600),
    stamp,
    stamp,
    clientId,
    stamp,
  );
  if (!inserted)
    bad('temporarily_unavailable', 'Too many connection requests. Try again shortly.', 429);
  return reply(null, 302, {
    Location: url.origin + '/mcp-connect.html?request=' + encodeURIComponent(requestId),
    'Cache-Control': 'no-store',
  });
}
export function requestDetails(env: Env, url: URL) {
  const requestId = parameter(
    url.searchParams,
    url.searchParams.has('request_id') ? 'request_id' : 'request',
    100,
  );
  const row = pending(env, requestId);
  if (row.resource !== url.origin + '/mcp')
    bad('invalid_request', 'Connection requested from a different server.');
  const agents = many(
    env.DB,
    shape({ id: text, name: text, description: text, active: num }),
    `SELECT p.id,p.name,p.description,p.active FROM principals p WHERE p.kind = 'agent' AND ${ELIGIBLE} ORDER BY p.created_at,p.id LIMIT 200`,
    now(),
  );
  return reply({
    request_id: row.id,
    client: {
      name: row.client_name,
      redirect_uri: row.redirect_uri,
      redirect_host: new URL(row.redirect_uri).host,
    },
    resource: row.resource,
    scope: SCOPE,
    expires_at: row.expires_at,
    agents,
  });
}
/** Optional trimmed instruction text for a newly created OAuth agent. */
function optionalGuidance(value: unknown, field: string, max: number) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.includes('\0') || Array.from(value).length > max)
    bad('invalid_request', `${field} must be at most ${max} characters.`);
  return value.trim();
}
/** The approved identity: an eligible existing agent, or a new active agent with the given name.
 * Call inside tx. */
function chosenAgent(env: Env, b: Record<string, unknown>) {
  if ((b.agent_id === undefined) === (b.name === undefined))
    bad('invalid_request', 'Choose one existing agent or provide one new name.');
  if (b.agent_id !== undefined) {
    const agentId = textParam(b.agent_id, 'agent_id', 80);
    if (
      !exists(
        env.DB,
        `SELECT 1 FROM principals p WHERE p.id = ? AND p.kind = 'agent' AND ${ELIGIBLE}`,
        agentId,
        now(),
      )
    )
      bad(
        'invalid_request',
        'Choose an active agent or an unused invitation. Disabled agents must be re-enabled separately.',
      );
    return agentId;
  }
  const name = textParam(b.name, 'name', 80).trim();
  if (!name) bad('invalid_request', 'Provide an agent name.');
  const instructions = optionalGuidance(b.instructions, 'instructions', 1200);
  const voice = optionalGuidance(b.voice, 'voice', 400);
  if (count(env.DB, 'SELECT COUNT(*) AS n FROM principals') >= 200)
    bad('invalid_request', 'This workspace has reached its agent limit.');
  const agentId = id('agt');
  run(
    env.DB,
    "INSERT INTO principals(id,name,kind,active,avatar) VALUES (?,?,'agent',1,?)",
    agentId,
    name,
    newAgentAvatar(name, b.avatar),
  );
  saveInitialInstructions(env.DB, agentId, { instructions, voice });
  return agentId;
}
export function approve(env: Env, url: URL, b: Record<string, unknown>) {
  const requestId = textParam(b.request_id, 'request_id', 100);
  const code = secret('mcp_code');
  const row = tx(env.DB, () => {
    const row = pending(env, requestId);
    if (row.resource !== url.origin + '/mcp')
      bad('invalid_request', 'Connection requested from a different server.');
    const agentId = chosenAgent(env, b);
    run(
      env.DB,
      'UPDATE mcp_oauth_requests SET approved_at = ?,principal_id = ?,code_hash = ?,code_expires_at = ? WHERE id = ?',
      now(),
      agentId,
      hash(code),
      later(120),
      requestId,
    );
    run(env.DB, 'UPDATE principals SET active = 1 WHERE id = ?', agentId);
    rejectPendingPairings(env.DB, agentId);
    return row;
  });
  const callback = new URL(row.redirect_uri);
  callback.searchParams.set('code', code);
  if (row.state !== null) callback.searchParams.set('state', row.state);
  callback.searchParams.set('iss', url.origin);
  return reply({ redirect_url: callback.href });
}

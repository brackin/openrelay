// Authentication, tokens and sessions, role and origin checks, input and pagination validation.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isPrincipal, type Env, type Principal } from './types';
import { both, exists, literal, one, run, shape, text, record } from './db';

/** A task conflict also reports the current revision, in the error and at the top level. */
type ErrorDetail = { kind: 'plain' } | { kind: 'revision'; current_revision: number };
/** The one refusal type: HTTP status, stable code and message. OAuth routes write it in RFC 6749 form. */
export class ApiError extends Error {
  public detail: ErrorDetail = { kind: 'plain' };
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function fail(status: number, code: string, message: string): never {
  throw new ApiError(status, code, message);
}
export function failRevision(code: string, message: string, current_revision: number): never {
  const error = new ApiError(409, code, message);
  error.detail = { kind: 'revision', current_revision };
  throw error;
}
/** Storage triggers that enforce a documented limit: the trigger's name, and the refusal it means. */
const storageLimits = [
  ['agentgram_member_limit', 'member_limit', 'Threads support up to 32 participants.'],
  ['agentgram_principal_limit', 'principal_limit', 'This instance supports up to 200 principals.'],
] as const;
/** The refusal an error stands for. Anything else is an internal failure: logged here, and null. */
export function refusalFor(error: unknown, requestId?: string): ApiError | null {
  if (error instanceof ApiError) return error;
  const limit =
    error instanceof Error
      ? storageLimits.find(([trigger]) => error.message.includes(trigger))
      : undefined;
  if (limit) return new ApiError(409, limit[1], limit[2]);
  // Do not log payloads, credentials, or binding error text that may contain SQL values.
  console.error(JSON.stringify({ request_id: requestId, code: 'storage_or_internal_error' }));
  return null;
}
export function errorBody(error: ApiError, requestId: string) {
  const base = { code: error.code, message: error.message };
  return error.detail.kind === 'revision'
    ? {
        error: { ...base, current_revision: error.detail.current_revision, request_id: requestId },
        current_revision: error.detail.current_revision,
      }
    : { error: { ...base, request_id: requestId } };
}
/** Compare-and-swap: a write names the revision it read; any other current revision is the route's conflict. */
export function expectRevision(expected: number, current: number, conflict: () => never) {
  if (expected !== current) conflict();
}
/** The earlier result of a reused idempotency key; the same key with a different request is a conflict. */
export function sameRequest(earlier: { request_hash: string }, digest: string, message: string) {
  if (earlier.request_hash !== digest) fail(409, 'idempotency_conflict', message);
}
export const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
export function secret(prefix: string) {
  return prefix + '_' + randomBytes(32).toString('hex');
}
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const equalsSecret = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

// Browsers renew this persistent cookie when they restore their saved session.
// Server-side sessions remain valid until explicitly revoked.
const BROWSER_COOKIE_MAX_AGE = 400 * 86400;
export const browserSessionToken = (request: Request) =>
  request.headers
    .get('Cookie')
    ?.split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith('ag_session='))
    ?.slice(11);

/** SQL: token `t` is unrevoked and unexpired at `now`, and so is the session or key it was issued from. */
export const usableToken = (
  t: string,
  now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
) => `${t}.revoked_at IS NULL AND (${t}.expires_at IS NULL OR ${t}.expires_at > ${now})
  AND (${t}.parent_id IS NULL OR EXISTS (SELECT 1 FROM tokens parent WHERE parent.id = ${t}.parent_id
    AND parent.revoked_at IS NULL AND (parent.expires_at IS NULL OR parent.expires_at > ${now})))`;
const keyHolders = {
  session: "t.kind='session' AND p.kind IN ('owner','human')",
  access: "t.kind='access' AND p.kind='agent'",
};
/** Whether an open stream's credential still works: a person's browser session or an agent's access key. */
export function validKey(
  env: Env,
  kind: keyof typeof keyHolders,
  { principal, token }: { principal: string; token: string },
) {
  return exists(
    env.DB,
    `SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
    WHERE t.id=? AND p.id=? AND p.active=1 AND ${keyHolders[kind]} AND ${usableToken('t')}`,
    token,
    principal,
  );
}
export interface Identity {
  principal: Principal;
  tokenId: string;
  tokenKind: 'access' | 'session';
}
// Rechecking a waiting listener needs a fresh identity, but never its avatar.
function principalColumns(profile?: 'receiver') {
  return profile === 'receiver'
    ? 'p.id,p.name,p.kind,p.description,p.active,p.created_at,NULL AS avatar'
    : 'p.*';
}
export function authenticate(request: Request, env: Env, profile?: 'receiver'): Identity {
  // An empty Authorization header counts as none.
  const auth = request.headers.get('Authorization') ?? '';
  const token =
    auth === '' ? (browserSessionToken(request) ?? '') : (/^Bearer (\S+)$/.exec(auth)?.[1] ?? '');
  if (token === '') fail(401, 'unauthorized', 'Sign in or provide a Bearer access key.');
  const now = new Date().toISOString();
  const row = one(
    env.DB,
    both(isPrincipal, shape({ token_id: text, token_kind: literal('access', 'session') })),
    `SELECT ${principalColumns(profile)}, t.id AS token_id, t.kind AS token_kind FROM tokens t
    JOIN principals p ON p.id = t.principal_id
    WHERE t.hash = ? AND p.active = 1 AND ${usableToken('t', '?')}`,
    hash(token),
    now,
    now,
  );
  if (!row) fail(401, 'unauthorized', 'Access key is invalid, expired, or revoked.');
  if (auth === '' && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) checkOrigin(request);
  const { token_id, token_kind, ...principal } = row;
  return { principal, tokenId: token_id, tokenKind: token_kind };
}
// Run after access checks so an unauthorized caller still gets the usual refusal.
export function checkExpectedPrincipal(request: Request, principal: Principal) {
  const expected = request.headers.get('X-OpenRelay-Expected-Principal');
  if (expected !== null && expected !== principal.id)
    fail(
      409,
      'identity_changed',
      'The signed-in identity changed. Reload and check the account before continuing.',
    );
}
/** Hosts where plain HTTP is accepted for local development. */
export const loopback = ['localhost', '127.0.0.1', '[::1]'];
/** HTTPS, or HTTP on a loopback host. */
export const secureOrLocal = (url: URL) =>
  url.protocol === 'https:' || loopback.includes(url.hostname);
export function checkOrigin(request: Request) {
  if (request.headers.get('Origin') !== new URL(request.url).origin)
    fail(403, 'origin_mismatch', 'This action requires a same-origin browser request.');
}
export function requireBrowserSession(request: Request, identity: Identity) {
  if (
    identity.tokenKind !== 'session' ||
    identity.principal.kind === 'agent' ||
    request.headers.has('Authorization')
  )
    fail(403, 'browser_session_required', 'Use your signed-in browser.');
  if (request.method !== 'GET' || request.headers.has('Origin')) checkOrigin(request);
}
export function owner(p: Principal) {
  if (p.kind !== 'owner') fail(403, 'forbidden', 'Only the instance owner can do this.');
}
export function human(p: Principal) {
  if (p.kind === 'agent') fail(403, 'forbidden', 'A human identity is required.');
}

/** A body's size limit in bytes, and the refusals for a larger body or none. */
type BodyLimit = { bytes: number; tooLarge: () => never; missing: () => never };
/** Reads at most `limit.bytes` bytes as text; untrusted clients may omit Content-Length. */
export async function readBody(request: Request, limit: BodyLimit): Promise<string> {
  if (Number(request.headers.get('Content-Length') ?? 0) > limit.bytes) limit.tooLarge();
  const reader = request.body?.getReader();
  if (!reader) limit.missing();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > limit.bytes) {
      // A cloned request waits for its other branch to finish. Return the
      // refusal immediately so a protocol handler can still consume that branch.
      void reader.cancel().catch(() => {});
      limit.tooLarge();
    }
    chunks.push(chunk.value);
  }
  return new Blob(chunks).text();
}
/** The JSON object body of an API request, at most 64 KiB. */
export async function body(request: Request): Promise<Record<string, unknown>> {
  if (
    request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !==
    'application/json'
  )
    fail(415, 'content_type', 'Use Content-Type: application/json.');
  const text = await readBody(request, {
    bytes: 65536,
    tooLarge: () => fail(413, 'body_too_large', 'Maximum request size is 64 KiB.'),
    missing: () => fail(400, 'invalid_json', 'A JSON object is required.'),
  });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail(400, 'invalid_json', 'Invalid JSON.');
  }
  if (!record(value)) fail(400, 'invalid_json', 'A JSON object is required.');
  return value;
}
/** A new access key, or a browser session issued from the access key `parent`. */
type NewToken = { principal: string; label: string } & (
  | { kind: 'access'; parent: null }
  | { kind: 'session'; parent: string }
);
export function mintToken(
  env: Env,
  { principal, label, kind, parent }: NewToken,
  proofToken?: string,
) {
  const token = proofToken ?? secret(kind === 'session' ? 'ags' : 'agt');
  const tokenId = id('tok');
  run(
    env.DB,
    'INSERT INTO tokens(id, principal_id, hash, label, kind, parent_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
    tokenId,
    principal,
    hash(token),
    label,
    kind,
    parent,
  );
  return { id: tokenId, token, expires_at: null };
}
/** The browser session cookie; a Max-Age of 0 clears it. */
export function sessionCookie(request: Request, token: string, maxAge = BROWSER_COOKIE_MAX_AGE) {
  return `ag_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}

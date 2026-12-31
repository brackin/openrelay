// @ts-check
// Bounded retries are safe only for reads, acknowledgments, pairing and keyed writes.
// Keep the serialized body and idempotency key identical across every attempt.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { backoff, pause } from './private-state.mjs';
import { ROUTES } from './routes.mjs';
const transient = new Set([408, 429, 500, 502, 503, 504]);
// An acknowledgment is idempotent, so it may be retried like a read.
const acks = [ROUTES.ack_message, ROUTES.acknowledge_message].map(({ method, path }) => ({
  method,
  path: new RegExp(path.replace(/\{\w+\}/g, '[^/]+') + '$'),
}));
const messagePath = new RegExp(ROUTES.read_message.path.replace('{id}', '[^/]+') + '$');
/** @param {URL} url */
export const instanceProtocol = (url) =>
  url.protocol === 'https:' ||
  (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
// An instance address: HTTPS, or HTTP only on this host for local development, with no
// credentials, query or fragment.
/** @type {(url: URL) => boolean} */
export const instanceAddress = (url) =>
  !url.username && !url.password && !url.search && !url.hash && instanceProtocol(url);

// One process can run the launcher and then the client or installer. Prepare
// transport once, before either entry reads private stdin.
let prepared = false;
// Node fetch does not use shell proxy variables unless explicitly enabled: relaunch with
// --use-env-proxy when a proxy is configured, the flag is supported and no choice was made.
const proxyRelaunchNeeded = () =>
  ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((name) => process.env[name]) &&
  !['0', '1'].includes(process.env.NODE_USE_ENV_PROXY ?? '') &&
  !process.execArgv.includes('--use-env-proxy') &&
  process.allowedNodeEnvironmentFlags.has('--use-env-proxy');
/** Runs this command again with the proxy enabled when needed, forwarding signals, then exits with its status. */
export async function prepareTransport() {
  if (prepared) return;
  prepared = true;
  const keys = Object.keys(process.env);
  for (const prefix of ['AGENTGRAM_', 'AGENTPENPAL_'])
    for (const key of keys)
      if (key.startsWith(prefix))
        process.env['OPENRELAY_' + key.slice(prefix.length)] ??= process.env[key];

  if (!proxyRelaunchNeeded()) return;
  // Never send loopback traffic to a configured proxy on relaunch.
  const bypass = [process.env.no_proxy, process.env.NO_PROXY, 'localhost', '127.0.0.1', '[::1]']
    .filter(Boolean)
    .join(',');
  const child = spawn(
    process.execPath,
    ['--use-env-proxy', ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: 'inherit',
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', NO_PROXY: bypass, no_proxy: bypass },
    },
  );
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM']))
    process.once(signal, () => child.kill(signal));
  child.on('error', () => {
    console.error('Unable to start the proxy-enabled client.');
    process.exit(1);
  });
  await new Promise(() =>
    child.once('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1))),
  );
}
/**
 * One instance's API, called with a saved identity's key: each call names a request target from
 * route() and may add a query string (starting with ?). The target's method and the identity's
 * key always apply; options cannot replace them.
 * @param {{ url: string, token: string }} identity
 * @param {typeof requestJSON} [request] Replaced only by tests.
 * @returns {(target: import('./routes.mjs').Target, options?: Omit<RequestOptions, 'method' | 'token'> & { query?: string }) => Promise<any>}
 */
export const instanceApi =
  (identity, request = requestJSON) =>
  ({ method, path }, { query = '', ...options } = {}) =>
    request(identity.url.replace(/\/$/, '') + '/api/v1' + path + query, {
      ...options,
      method,
      token: identity.token,
    });

/**
 * A failed request. `status`, `code` and `current_revision` come from the instance's error
 * response; an uncertain keyed write carries the key that a retry must reuse.
 * @typedef {Pick<RequestError, 'status' | 'retryAfter'>} Refusal
 * @typedef {Error & { status?: number, code?: string, retryAfter?: string, current_revision?: number, deliveryUncertain?: true, idempotencyKey?: string }} RequestError
 */
/**
 * @typedef {{ method?: string, token?: string, body?: unknown, send?: boolean, idempotencyKey?: string, headers?: Record<string, string>, signal?: AbortSignal }} RequestOptions
 * @typedef {{ fetchImpl?: typeof fetch, wait?: (milliseconds: number, signal?: AbortSignal) => Promise<unknown>, now?: () => number, random?: () => number }} Dependencies
 */
/**
 * The serialized body, which must fit in the wire envelope.
 * @param {unknown} body
 */
function encodeBody(body) {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  if (encoded !== undefined && Buffer.byteLength(encoded, 'utf8') > 65536)
    throw new Error('Serialized request must fit in 64 KiB.');
  return encoded;
}
/**
 * Reads, acknowledgments and keyed sends may be retried.
 * @param {string} method
 * @param {string} pathname
 * @param {{ send:boolean, headers:Record<string,string> }} options
 */
function retryPolicy(method, pathname, { send, headers }) {
  const write = send || acks.some((ack) => method === ack.method && ack.path.test(pathname));
  // Identity and routing lookups can hold up the actual send. A full contact
  // directory (with avatars) or a page of history may legitimately take longer.
  const lookup =
    method === 'GET' &&
    (pathname.endsWith(ROUTES.probe.path) ||
      pathname.endsWith(ROUTES.read_me.path) ||
      messagePath.test(pathname) ||
      (pathname.endsWith(ROUTES.list_principals.path) &&
        headers['X-OpenRelay-Omit-Avatar'] === '1'));
  return { retryable: method === 'GET' || write, quickRetry: write || lookup };
}
/**
 * Reject invalid HTTP header bytes before fetch can mistake a local error for an
 * uncertain send. Preserve previously accepted keys, including Latin-1 bytes.
 * @param {string} key
 */
export function idempotencyHeader(key) {
  if (typeof key !== 'string' || !key.trim() || /[^\t\x20-\x7e\x80-\xff]/.test(key))
    throw new Error(
      'Use a nonempty --idempotency-key valid in an HTTP header. Printable ASCII is recommended.',
    );
  return key;
}
/**
 * A request's wire form, its retry key when sending, and whether it may be retried: reads,
 * acknowledgments and keyed sends may.
 * @param {string} url
 * @param {RequestOptions} options
 */
function prepareRequest(
  url,
  { method = 'GET', token, body, send = false, idempotencyKey, headers = {}, signal },
) {
  const encoded = encodeBody(body);
  const key = send ? idempotencyHeader(idempotencyKey ?? randomUUID()) : undefined;
  const pathname = new URL(url).pathname;
  return {
    url,
    method,
    headers: {
      ...headers,
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(encoded === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key === undefined ? {} : { 'Idempotency-Key': key }),
    },
    encoded,
    signal,
    send,
    key,
    ...retryPolicy(method, pathname, { send, headers }),
  };
}
/** @typedef {ReturnType<typeof prepareRequest>} PreparedRequest */
/**
 * The caller's signal, if any, bounded by the time left before the deadline.
 * @param {PreparedRequest} request
 * @param {number} remaining
 * @param {RequestError | undefined} lastError
 */
function attemptSignal({ signal, quickRetry }, remaining, lastError) {
  // A stalled first send used to exhaust the entire retry window. Leave
  // long polls alone and give a retry the full remaining budget.
  const budget = quickRetry && !lastError ? Math.min(remaining, 1500) : remaining;
  const timeout = AbortSignal.timeout(Math.max(1, budget));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
/**
 * A response's JSON body, or undefined: proxies may return HTML, never echo it.
 * @param {Response} response
 * @returns {Promise<any>}
 */
async function jsonBody(response) {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}
/** @param {Response} response */
function serverCooldown(response) {
  const value = response.headers.get('Retry-After');
  return value && value.length <= 100 && retryAfterDelay(value) > 0 ? value : undefined;
}
/**
 * The failure a response reports: its status, and the instance's error code and current revision.
 * @param {Response} response
 * @param {any} data
 */
function responseError(response, data) {
  if (response.ok) return new Error('Invalid JSON response.');
  const detail = data?.error ?? {};
  /** @type {RequestError} */
  const error = new Error(
    `${response.status}: ${typeof detail.message === 'string' ? detail.message : 'Request failed'}`,
  );
  error.status = response.status;
  const after = serverCooldown(response);
  if (after) error.retryAfter = after;
  if (typeof detail.code === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(detail.code))
    error.code = detail.code;
  if (Number.isSafeInteger(detail.current_revision) && detail.current_revision > 0)
    error.current_revision = detail.current_revision;
  return error;
}
/** @type {(send: boolean) => RequestError} */
const transportError = (send) =>
  new Error(
    send
      ? 'The message delivery could not be confirmed after a connection error or timeout.'
      : 'No response was received from the instance before the request failed (connection error or timeout). This is usually a cold start or a network hiccup; run the same command again.',
  );
/** The CLI release the instance last advertised in this process, from any API response. */
let advertisedRelease = /** @type {string | null} */ (null);
/** The CLI version the instance's responses name (X-OpenRelay-CLI-Version), or null. */
export const advertisedCliVersion = () => advertisedRelease;
/** @param {Response} response */
function noteRelease(response) {
  const value = response.headers?.get?.('X-OpenRelay-CLI-Version');
  if (
    typeof value === 'string' &&
    value.length <= 100 &&
    /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(value)
  )
    advertisedRelease = value;
}
/**
 * One attempt: the parsed response, or the failure to retry with any Retry-After it carries.
 * Throws the caller's abort, or a permanent HTTP failure.
 * @param {PreparedRequest} request
 * @param {number} deadline
 * @param {{ fetchImpl: typeof fetch, now: () => number, lastError?: RequestError }} attempt
 * @returns {Promise<{ data: any } | { error: RequestError, retryAfter?: string | null }>}
 */
async function attemptRequest(request, deadline, { fetchImpl, now, lastError }) {
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      redirect: 'error',
      headers: request.headers,
      body: request.encoded,
      signal: attemptSignal(request, deadline - now(), lastError),
    });
  } catch {
    request.signal?.throwIfAborted();
    return { error: transportError(request.send) };
  }
  noteRelease(response);
  const data = await jsonBody(response);
  request.signal?.throwIfAborted();
  if (response.ok && data !== undefined) return { data };
  const error = responseError(response, data);
  if (!response.ok && !transient.has(response.status)) {
    // Rejection of a retry says nothing about whether an earlier send reached the server.
    if (lastError && request.key) throw uncertainFailure(lastError, request.key);
    throw error;
  }
  return { error, retryAfter: response.headers.get('Retry-After') };
}
/** Delay in milliseconds from Retry-After, in seconds or HTTP date format.
 * @param {string | null | undefined} value */
export function retryAfterDelay(value, now = Date.now) {
  if (!value) return 0;
  const delay = /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value) * 1000
    : Date.parse(value) - now();
  // Node turns delays beyond the timer range into a one-millisecond retry.
  return delay > 0 ? Math.min(Math.ceil(delay), 2147483647) : 0;
}
/**
 * A later process must reuse a send's key if the final response is uncertain. Carries only
 * retry metadata; never the request body or authorization.
 * @param {RequestError} error
 * @param {string | undefined} key The send's idempotency key; none when not sending.
 * @returns {RequestError}
 */
function uncertainFailure(error, key) {
  if (key === undefined) return error;
  /** @type {RequestError} */
  const failure = new Error(error.message);
  failure.deliveryUncertain = true;
  failure.idempotencyKey = key;
  return failure;
}
/** @param {number} attempts @param {RequestError | undefined} error */
function reportRecovery(attempts, error) {
  console.warn(
    JSON.stringify({ code: 'request_recovered', attempts, status: error?.status ?? null }),
  );
}
/** @param {Dependencies} [dependencies] */
function transportDependencies({
  fetchImpl = fetch,
  wait = pause,
  now = Date.now,
  random = Math.random,
} = {}) {
  return { fetchImpl, wait, now, random };
}
/**
 * Up to three attempts within one 30-second deadline, waiting between them.
 * @param {PreparedRequest} request
 * @param {Dependencies} [dependencies]
 */
async function attempts(request, dependencies) {
  const { fetchImpl, wait, now, random } = transportDependencies(dependencies);
  // Share one deadline across requests and waits; do not multiply the old 30s bound.
  const deadline = now() + 30000;
  let lastError;
  for (let attempt = 0; ; attempt++) {
    request.signal?.throwIfAborted();
    const outcome = await attemptRequest(request, deadline, { fetchImpl, now, lastError });
    if ('data' in outcome) {
      if (attempt > 0) reportRecovery(attempt + 1, lastError);
      return outcome.data;
    }
    lastError = outcome.error;
    if (!request.retryable || attempt === 2) break;
    const jittered = backoff(attempt, 250, 30000) + Math.floor(random() * 250);
    const delay = Math.max(jittered, retryAfterDelay(outcome.retryAfter, now));
    // A longer server cooldown is left to the caller/host scheduler, never shortened.
    if (delay >= deadline - now()) break;
    await wait(delay, request.signal);
    request.signal?.throwIfAborted();
    if (now() >= deadline) break;
  }
  throw uncertainFailure(lastError, request.key);
}
/**
 * @param {string} url
 * @param {RequestOptions} [options]
 * @param {Dependencies} [dependencies] Replaced only by tests.
 * @returns {Promise<any>} The parsed JSON response.
 */
export async function requestJSON(url, options = {}, dependencies) {
  return attempts(prepareRequest(url, options), dependencies);
}
/**
 * Public invitation lookup is read-only. Redemption accepts a replay of the same proof.
 * @param {string} base
 * @param {string} code
 * @param {string} [tokenHash]
 */
export async function requestInvitation(base, code, tokenHash) {
  const { method, path } =
    tokenHash === undefined ? ROUTES.resolve_invitation : ROUTES.request_pairing;
  const request = prepareRequest(base + '/api/v1' + path, {
    method,
    body: { code, token_hash: tokenHash },
  });
  return attempts({ ...request, retryable: true });
}

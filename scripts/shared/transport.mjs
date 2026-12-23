// @ts-check
// Bounded retries are safe only for reads, acknowledgments and keyed writes.
// Keep the serialized body and idempotency key identical across every attempt.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { deliverDirect } from '../listener/direct-delivery.mjs';
import { backoff } from './private-state.mjs';
import { ROUTES } from './routes.mjs';
const transient = new Set([408, 429, 500, 502, 503, 504]);
// An acknowledgment is idempotent, so it may be retried like a read.
const acks = [ROUTES.ack_message, ROUTES.acknowledge_message].map(({ method, path }) => ({
  method,
  path: new RegExp(path.replace(/\{\w+\}/g, '[^/]+') + '$'),
}));
/** @param {URL} url */
export const instanceProtocol = (url) =>
  url.protocol === 'https:' ||
  (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
// An instance address: HTTPS, or HTTP only on this host for local development, with no
// credentials, query or fragment.
/** @type {(url: URL) => boolean} */
export const instanceAddress = (url) =>
  !url.username && !url.password && !url.search && !url.hash && instanceProtocol(url);
/** @type {(milliseconds: number) => Promise<void>} */
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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
  for (const prefix of ['AGENTPEERCHAT_', 'AGENTGRAM_', 'AGENTPENPAL_'])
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
 * @typedef {Error & { status?: number, code?: string, current_revision?: number, deliveryUncertain?: true, idempotencyKey?: string }} RequestError
 */
/**
 * @typedef {{ method?: string, token?: string, body?: unknown, send?: boolean, idempotencyKey?: string, headers?: Record<string, string>, signal?: AbortSignal }} RequestOptions
 * @typedef {{ fetchImpl?: typeof fetch, wait?: (milliseconds: number) => Promise<unknown>, now?: () => number, random?: () => number }} Dependencies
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
 * @param {boolean} send
 * @param {string} pathname
 */
const retryable = (method, send, pathname) =>
  method === 'GET' || send || acks.some((ack) => method === ack.method && ack.path.test(pathname));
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
  const key = send ? (idempotencyKey ?? randomUUID()) : undefined;
  const pathname = new URL(url).pathname;
  return {
    url,
    method,
    headers: {
      ...headers,
      ...(pathname.endsWith('/client/release') ? { 'X-OpenRelay-Client': 'openrelay' } : {}),
      Authorization: `Bearer ${token}`,
      ...(encoded === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key === undefined ? {} : { 'Idempotency-Key': key }),
    },
    encoded,
    signal,
    send,
    key,
    retryable: retryable(method, send, pathname),
  };
}
/** @typedef {ReturnType<typeof prepareRequest>} PreparedRequest */
/**
 * The caller's signal, if any, bounded by the time left before the deadline.
 * @param {AbortSignal | undefined} signal
 * @param {number} remaining
 */
function attemptSignal(signal, remaining) {
  const timeout = AbortSignal.timeout(Math.max(1, remaining));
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
  const value =
    response.headers?.get?.('X-OpenRelay-CLI-Version') ??
    response.headers?.get?.('X-AgentPeerChat-CLI-Version');
  if (
    typeof value === 'string' &&
    value.length <= 100 &&
    /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(value)
  )
    advertisedRelease = value;
}
/** @type {(response: Response | undefined) => boolean} */
const permanentFailure = (response) =>
  response !== undefined && !response.ok && !transient.has(response.status);
/**
 * One attempt: the parsed response, or the failure to retry with any Retry-After it carries. If
 * handling a successful response throws (a null body on a send, or direct delivery after one),
 * the attempt keeps the previous error. Throws the caller's abort, or a permanent HTTP failure.
 * @param {PreparedRequest} request
 * @param {number} deadline
 * @param {{ fetchImpl: typeof fetch, now: () => number }} dependencies
 * @returns {Promise<{ data: any } | { error?: RequestError, retryAfter?: string | null }>}
 */
async function attemptRequest(request, deadline, { fetchImpl, now }) {
  /** @type {{ error?: RequestError, retryAfter?: string | null }} */
  const failure = {};
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      redirect: 'error',
      headers: request.headers,
      body: request.encoded,
      signal: attemptSignal(request.signal, deadline - now()),
    });
    noteRelease(response);
    const data = await jsonBody(response);
    if (response.ok && data !== undefined) {
      if (request.send && data.direct) await deliverDirect(data.direct, { fetchImpl });
      return { data };
    }
    failure.error = responseError(response, data);
    if (permanentFailure(response)) throw failure.error;
    failure.retryAfter = response.headers.get('Retry-After');
  } catch (error) {
    request.signal?.throwIfAborted();
    // Do not reinterpret permanent HTTP failures as transport failures.
    if (permanentFailure(response)) throw error;
    if (response === undefined) failure.error = transportError(request.send);
  }
  return failure;
}
/**
 * How long to wait before the next attempt: backoff with jitter, or longer if the instance's
 * Retry-After (seconds or an HTTP date) asks for it.
 * @param {number} attempt
 * @param {string | null | undefined} retryAfter
 * @param {{ random: () => number, now: () => number }} dependencies
 */
function retryDelay(attempt, retryAfter, { random, now }) {
  const delay = backoff(attempt, 250, 30000) + Math.floor(random() * 250);
  if (retryAfter === null || retryAfter === undefined) return delay;
  const seconds = /^\d+(?:\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN;
  const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now();
  return Number.isFinite(requested) ? Math.max(delay, requested) : delay;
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
/**
 * Up to three attempts within one 30-second deadline, waiting between them.
 * @param {PreparedRequest} request
 * @param {Required<Dependencies>} dependencies
 */
async function attempts(request, { fetchImpl, wait, now, random }) {
  // Share one deadline across requests and waits; do not multiply the old 30s bound.
  const deadline = now() + 30000;
  // Every attempt replaces this before it can be thrown.
  /** @type {RequestError} */
  let lastError = new Error('Request failed');
  for (let attempt = 0; attempt < 3; attempt++) {
    request.signal?.throwIfAborted();
    const outcome = await attemptRequest(request, deadline, { fetchImpl, now });
    if ('data' in outcome) return outcome.data;
    lastError = outcome.error ?? lastError;
    if (!request.retryable || attempt === 2) break;
    const delay = retryDelay(attempt, outcome.retryAfter, { random, now });
    // A longer server cooldown is left to the caller/host scheduler, never shortened.
    if (delay >= deadline - now()) break;
    await wait(delay);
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
export async function requestJSON(
  url,
  options = {},
  { fetchImpl = fetch, wait = sleep, now = Date.now, random = Math.random } = {},
) {
  return attempts(prepareRequest(url, options), { fetchImpl, wait, now, random });
}

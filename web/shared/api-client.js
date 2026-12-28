// @ts-check
// Shared transport plus the session-ended signal; each screen owns its drafts and stale-request guards.

/**
 * @typedef {Error & { status?: number, code?: string, retryAfter?: number }} ApiError
 * @typedef {{ method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', data?: unknown, key?: string, expected?: string | number, expectedPrincipal?: string, transcript?: string, signal?: AbortSignal, onResponse?: (response: Response) => void }} RequestOptions
 * @typedef {(path: string, options?: RequestOptions) => Promise<any>} Api
 */
const session = new EventTarget();

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/** A restored write must keep its exact key when converted to a request header.
 * @param {unknown} key @param {number} limit @returns {key is string} */
export function retryKey(key, limit) {
  return (
    typeof key === 'string' &&
    key.length <= limit &&
    /^[\x20-\x7e]+$/.test(key) &&
    key.trim() === key
  );
}

/** Tells the page's one listener that a current request found the session ended or changed. @param {ApiError} [error] */
export function signedOut(
  error = Object.assign(new Error('Your session has ended. Sign in again.'), { status: 401 }),
) {
  session.dispatchEvent(new CustomEvent('signed-out', { detail: error }));
}
/** @param {(error: ApiError) => void} listener */
export function onSignedOut(listener) {
  session.addEventListener('signed-out', (event) =>
    listener(/** @type {CustomEvent} */ (event).detail),
  );
}
/** Reports a 401 to the page's listener; true when it did. @param {any} error */
export function unauthorized(error) {
  if (error?.status !== 401) return false;
  signedOut(error);
  return true;
}
/** A session change or temporary refusal says nothing about the outcome of an
 * earlier attempt with the same key. Preserve it for the original user.
 * @param {ApiError | {status?:number,code?:string}} error */
export const rejected = (error) =>
  error?.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 408, 429].includes(error.status) &&
  error.code !== 'identity_changed';
/** @param {unknown} data */
function bodyKey(data) {
  if (!data || typeof data !== 'object' || !('idempotency_key' in data)) return;
  if (typeof data.idempotency_key === 'string') return data.idempotency_key;
}
/** @param {RequestOptions} options @param {string} [principal] */
function requestHeaders({ method = 'GET', data, key, expected }, principal) {
  if (!key) key = bodyKey(data) ?? key;
  return {
    ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(key || method !== 'GET' ? { 'Idempotency-Key': key ?? crypto.randomUUID() } : {}),
    ...(expected === undefined ? {} : { 'If-Match': String(expected) }),
    ...(principal ? { 'X-OpenRelay-Expected-Principal': principal } : {}),
  };
}
/** @param {AbortSignal} [cancel] */
function requestSignal(cancel) {
  if (cancel?.aborted) return cancel;
  const timeout = AbortSignal.timeout(15000);
  if (!cancel || timeout.aborted) return timeout;
  if (AbortSignal.any) return AbortSignal.any([cancel, timeout]);

  // Browsers with timeout but no any still need to cancel superseded reads.
  const linked = new AbortController();
  for (const source of [cancel, timeout])
    source.addEventListener('abort', () => linked.abort(source.reason), { signal: linked.signal });
  return linked.signal;
}
/**
 * @param {RequestOptions} options
 * @param {string} [principal]
 * @returns {RequestInit}
 */
function requestInit(options, principal) {
  const { method = 'GET', data, signal } = options;
  return {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: requestSignal(signal),
    headers: {
      ...requestHeaders(options, principal),
      ...(options.transcript ? { 'X-OpenRelay-Transcript': options.transcript } : {}),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  };
}
/** @param {Response} response */
function retryAfter(response) {
  const value = response.headers.get('Retry-After');
  if (value === null) return;
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** @param {{ principal?: () => string | undefined, networkError?: string, responseError?: string }} [settings]
 * @returns {Api} */
export function createApiClient({
  principal,
  networkError = 'Couldn’t confirm the request. Check your connection and try again.',
  responseError = 'The server returned an unexpected response. Please try again.',
} = {}) {
  // The error for a response the server refused: an ended session, else the server's message.
  /** @param {Response} response @param {any} result @returns {ApiError} */
  function failure(response, result) {
    const message =
      response.status === 401
        ? 'Your session has ended. Sign in again.'
        : result.error?.message || 'The request couldn’t be completed. Please try again.';
    return Object.assign(new Error(message), {
      status: response.status,
      code: result.error?.code,
      retryAfter: retryAfter(response),
    });
  }
  // A rate-limiting proxy may return HTML. Preserve its retry constraints
  // without treating other malformed responses as authenticated API errors.
  /** @param {Response} response */
  function malformed(response) {
    return Object.assign(new Error(responseError), {
      status: [429, 503].includes(response.status) ? response.status : undefined,
      retryAfter: retryAfter(response),
    });
  }
  return async function api(path, options = {}) {
    let response;
    try {
      response = await fetch(
        '/api/v1' + path,
        requestInit(options, principal?.() ?? options.expectedPrincipal),
      );
    } catch {
      throw new Error(networkError);
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw malformed(response);
    }
    if (!isRecord(result)) throw malformed(response);
    if (!response.ok) throw failure(response, result);
    options.onResponse?.(response);
    return result;
  };
}

// @ts-check
// SSRF-safe HTTPS fetch for webhook callbacks: public-address checks, DNS pinning, size and time
// limits.
// Every outbound webhook must use this module.
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_BYTES = 256 * 1024;
const blockedV4 = new BlockList();
for (const [network, prefix] of /** @type {[string, number][]} */ ([
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]))
  blockedV4.addSubnet(network, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [network, prefix] of /** @type {[string, number][]} */ ([
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
])) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

/** Conservatively allow globally routed addresses, excluding special-use ranges. @param {unknown} address */
export function isPublicWebhookAddress(address) {
  if (typeof address !== 'string') return false;
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  // This also rejects mapped/compatible IPv4, NAT64, loopback, link-local, ULA,
  // multicast and zone-scoped addresses instead of relying on their spelling.
  return (
    family === 6 &&
    !address.includes('%') &&
    globalV6.check(address, 'ipv6') &&
    !blockedV6.check(address, 'ipv6')
  );
}

class WebhookFetchError extends Error {
  /** @param {string} code */
  constructor(code) {
    super('Webhook request could not be completed.');
    this.name = 'WebhookFetchError';
    this.code = code;
  }
}

/**
 * Hostnames that are private by name: a private or reserved IP literal, a single label, a trailing
 * dot or a private-use suffix. No DNS lookup happens here; send() checks the resolved addresses.
 * @param {string} host
 */
function blockedHost(host) {
  return (
    !host ||
    host.endsWith('.') ||
    /(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(host) ||
    (!isIP(host) && !host.includes('.')) ||
    (isIP(host) && !isPublicWebhookAddress(host))
  );
}

/** @param {unknown} value */
export function validateWebhookUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048) throw Error();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port)
      throw Error();
    if (blockedHost(url.hostname.replace(/^\[|\]$/g, ''))) throw Error();
    return url;
  } catch {
    throw new WebhookFetchError('destination_blocked');
  }
}

/**
 * @typedef {{ settled: boolean, req?: import('node:http').ClientRequest }} CallState
 * @typedef {(error: WebhookFetchError | null, response?: Response) => void} Finish
 * @typedef {{
 *   lookup: typeof dnsLookup, request: typeof httpsRequest, maxResponseBytes: number,
 *   state: CallState, finish: Finish, headersOnly: boolean,
 * }} Call
 */

/**
 * Dependency injection is for local transport tests; production uses the defaults below.
 * @param {{ lookup?: typeof dnsLookup, request?: typeof httpsRequest, timeoutMs?: number, maxResponseBytes?: number }} [options]
 */
export function createWebhookFetcher({
  lookup = dnsLookup,
  request = httpsRequest,
  timeoutMs = 10000,
  maxResponseBytes = MAX_BYTES,
} = {}) {
  /** @param {string | URL} input @param {RequestInit & { headersOnly?: boolean }} init @returns {Promise<Response>} */
  return function webhookFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
      /** @type {CallState} */ const state = { settled: false };
      const signal = init.signal;
      /** @type {Finish} */
      const finish = (error, response) => {
        if (state.settled) return;
        state.settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) {
          state.req?.destroy();
          reject(error);
        } else resolve(/** @type {Response} */ (response));
      };
      const abort = () => finish(new WebhookFetchError('aborted'));
      const timer = setTimeout(() => finish(new WebhookFetchError('timeout')), timeoutMs);
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(() =>
          send(input, init, {
            lookup,
            request,
            maxResponseBytes,
            state,
            finish,
            headersOnly: init.headersOnly === true,
          }),
        )
        .catch((error) =>
          finish(
            error instanceof WebhookFetchError ? error : new WebhookFetchError('delivery_failed'),
          ),
        );
    });
  };
}

/** Connects to a checked public address and sends the request. @param {string | URL} input @param {RequestInit} init @param {Call} call */
async function send(input, init, call) {
  const { lookup, request, state, finish } = call;
  const { url, host, method, headers, body } = prepareRequest(input, init);
  const literalFamily = isIP(host);
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await lookup(host, { all: true, verbatim: true });
  if (state.settled) return;
  const selected = publicAddresses(addresses);
  // Only TCP connection selection can try a second address. Keep a single
  // TLS session, signed request and deadline even when the first IP stalls.
  const connection = selected.alternate
    ? { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 }
    : { family: selected.first.family };
  state.req = request(
    {
      protocol: 'https:',
      hostname: host,
      port: 443,
      path: url.pathname + url.search,
      method,
      headers: Object.fromEntries(headers),
      agent: false,
      ...connection,
      servername: literalFamily ? undefined : host,
      rejectUnauthorized: true,
      lookup: pinnedLookup(selected),
    },
    (incoming) => receive(incoming, { ...call, method }),
  );
  state.req.on('error', () => finish(new WebhookFetchError('delivery_failed')));
  state.req.end(body);
}

/** The checked URL, method, headers and body of a request. @param {string | URL} input @param {RequestInit} init */
function prepareRequest(input, init) {
  const url = validateWebhookUrl(input instanceof URL ? input.href : input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const method = (init.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST'].includes(method)) throw new WebhookFetchError('invalid_request');
  const headers = new Headers(init.headers);
  if (headers.has('host') || headers.has('connection') || headers.has('transfer-encoding'))
    throw new WebhookFetchError('invalid_request');
  return { url, host, method, headers, body: requestBody(init.body, method, headers) };
}

/** Only POST carries a body: a string or bytes within the size limit. @param {RequestInit['body']} value @param {string} method @param {Headers} headers */
function requestBody(value, method, headers) {
  if (value == null) {
    headers.delete('Content-Length');
    return undefined;
  }
  if (typeof value !== 'string' && !(value instanceof Uint8Array))
    throw new WebhookFetchError('invalid_request');
  const body = Buffer.from(value);
  if (body.byteLength > MAX_BYTES || method !== 'POST')
    throw new WebhookFetchError('invalid_request');
  headers.set('Content-Length', String(body.byteLength));
  return body;
}

/** Public addresses approved for this connection. @param {import('node:dns').LookupAddress[]} addresses */
function publicAddresses(addresses) {
  // Reject a mixed public/private answer set, not just the chosen address.
  if (
    !Array.isArray(addresses) ||
    addresses.length > 64 ||
    addresses.some(
      (item) =>
        !item || !isPublicWebhookAddress(item.address) || item.family !== isIP(item.address),
    )
  )
    throw new WebhookFetchError('destination_blocked');
  // The deployed VM has IPv4 egress. Prefer a validated IPv4 answer when
  // available instead of repeatedly choosing an unreachable IPv6 route.
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0];
  if (!selected) throw new WebhookFetchError('destination_blocked');
  const alternate = addresses.find(
    ({ family, address }) => family === selected.family && address !== selected.address,
  );
  return { first: selected, alternate };
}

/**
 * Never re-resolve when opening the connection. Host/TLS verification
 * retain the original hostname while the socket uses only these checked IPs.
 * @param {ReturnType<typeof publicAddresses>} selected @returns {import('node:net').LookupFunction}
 */
function pinnedLookup({ first, alternate }) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (options?.all) callback(null, alternate ? [first, alternate] : [first]);
    else callback(null, first.address, first.family);
  };
}

/** @param {string | undefined} contentLength @param {number} limit */
const declaredTooLarge = (contentLength, limit) =>
  contentLength !== undefined &&
  (!/^\d+$/.test(String(contentLength)) || Number(contentLength) > limit);

/**
 * Delivery needs just the status and headers. Verification also reads a bounded body.
 * @param {import('node:http').IncomingMessage} incoming @param {Call & { method: string }} call
 */
function receive(incoming, { method, maxResponseBytes, state, finish, headersOnly }) {
  if (state.settled) {
    incoming.destroy();
    return;
  }
  const status = incoming.statusCode;
  if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) {
    finish(new WebhookFetchError('invalid_response'));
    return;
  }
  if (declaredTooLarge(incoming.headers['content-length'], maxResponseBytes)) {
    finish(new WebhookFetchError('response_too_large'));
    return;
  }
  /** @param {Buffer[] | null} chunks */
  const complete = (chunks) => {
    try {
      finish(null, toResponse(incoming, { method, status, chunks }));
    } catch {
      finish(new WebhookFetchError('invalid_response'));
    }
  };
  incoming.on('error', () => finish(new WebhookFetchError('delivery_failed')));
  if (headersOnly) {
    // The request has a dedicated socket. A slow or endless response body
    // must not hold its dispatch slot or turn a received status into a timeout.
    complete(null);
    incoming.destroy();
    return;
  }
  /** @type {Buffer[]} */ const chunks = [];
  let bytes = 0;
  incoming.on('data', (chunk) => {
    if (state.settled) return;
    const value = Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > maxResponseBytes) {
      finish(new WebhookFetchError('response_too_large'));
      return;
    }
    chunks.push(value);
  });
  incoming.on('aborted', () => finish(new WebhookFetchError('delivery_failed')));
  incoming.on('end', () => complete(chunks));
}

/**
 * Redirects are returned, never followed, including when a caller supplies
 * redirect:'follow'. No credential reaches a second URL.
 * @param {import('node:http').IncomingMessage} incoming @param {{ method: string, status: number, chunks: Buffer[] | null }} body
 */
function toResponse(incoming, { method, status, chunks }) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers))
    if (value !== undefined)
      for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  return new Response(
    chunks === null || method === 'HEAD' || [204, 205, 304].includes(status)
      ? null
      : Buffer.concat(chunks),
    { status, headers },
  );
}

export const webhookFetch = createWebhookFetcher();

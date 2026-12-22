// @ts-check
// Direct delivery accelerates a mailbox-committed message; it never creates another message.
import { listenForHints } from './direct-receiver.mjs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startQuickTunnel, failureReason } from './cloudflare-tunnel.mjs';
import { writeState, pause } from './private-state.mjs';
import { ROUTES } from './client-routes.mjs';
// Only a credential-free HTTPS (or local development HTTP) /openrelay/direct endpoint.
/** @type {(url: URL) => boolean} */
const directEndpoint = (url) =>
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  ['/openrelay/direct', '/agentpeerchat/direct'].includes(url.pathname) &&
  (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
/**
 * Forwards the signed direct hints a send response carries; failures never affect the send.
 * @param {unknown} items
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export async function deliverDirect(items, { fetchImpl = fetch } = {}) {
  if (!Array.isArray(items)) return;
  await Promise.allSettled(
    items.slice(0, 31).map(async (hint) => {
      const url = new URL(hint.endpoint);
      if (!directEndpoint(url)) return;
      if (
        typeof hint.payload !== 'string' ||
        Buffer.byteLength(hint.payload) > 65536 ||
        !/^([a-f0-9]{64})$/.test(hint.signature)
      )
        return;
      await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
        headers: {
          'Content-Type': 'application/json',
          [url.pathname === '/openrelay/direct'
            ? 'X-OpenRelay-Signature'
            : 'X-AgentPeerChat-Signature']: hint.signature,
        },
        body: hint.payload,
      });
    }),
  );
}
/**
 * Published direct-ingress state (direct-state.json), read by listen status.
 * @typedef {{ configured: false, mode: null, available: false, state: 'disabled' | 'cleared', endpoint: null, last_error: null }
 *   | { configured: true, mode: 'endpoint' | 'cloudflare-tunnel', available: boolean, state: 'ready' | 'stopped' | import('./cloudflare-tunnel.mjs').TunnelState, endpoint: string | null, last_error: string | null }} DirectStatus
 * @typedef {{ readonly configured: boolean, readonly available: boolean, readonly endpoint?: string | null, readonly state: DirectStatus['state'], readonly status?: DirectStatus, close: () => Promise<void> }} DirectIngress
 */
/** @param {string} root */
export async function clearDirectState(root) {
  // Teardown rewrites terminal states instead of unlinking files, so listen status
  // stays authoritative across crashes and never touches the private profile.
  await writeState(join(root, 'direct-state.json'), {
    configured: false,
    mode: null,
    available: false,
    state: 'cleared',
    endpoint: null,
    last_error: null,
  });
  await writeState(join(root, 'direct-key.json'), { cleared: true });
}

function defaultPort(url) {
  return url && ['127.0.0.1', 'localhost'].includes(url.hostname) ? url.port : 0;
}
/** @param {NodeJS.ProcessEnv} env */
function localPort(env) {
  const manual = env.OPENRELAY_DIRECT_URL;
  const url = manual ? new URL(manual) : null;
  if (url && !directEndpoint(url)) throw Error('Use an HTTPS /openrelay/direct endpoint.');
  const port = Number(env.OPENRELAY_DIRECT_PORT || defaultPort(url));
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (manual && port === 0))
    throw Error('Invalid local direct receiver port.');
  return port;
}
/** @param {string} root @returns {Promise<DirectIngress>} */
async function disableDirect(root) {
  // The explicit opt-out is authoritative: a stale tunnel status from a previous
  // incarnation must not outlive it.
  /** @type {DirectStatus} */
  const disabled = {
    configured: false,
    mode: null,
    available: false,
    state: 'disabled',
    endpoint: null,
    last_error: null,
  };
  await writeState(join(root, 'direct-state.json'), disabled);
  return {
    configured: false,
    available: false,
    endpoint: null,
    state: 'disabled',
    status: disabled,
    close: async () => {},
  };
}

// Serializing registration and removal prevents a late renewal from restoring a closed endpoint.
class EndpointRegistration {
  registered = false;
  closed = false;
  serial = Promise.resolve();
  /** @type {NodeJS.Timeout|undefined} */ timer;
  /** @type {string|null} */ lastError = null;
  /** @param {{identity:import('./native-runtime.mjs').Identity,key:string,manual:string|undefined,request:typeof import('./client-transport.mjs').requestJSON,signal:AbortSignal,publish:()=>Promise<void>}} options */
  constructor(options) {
    this.options = options;
    this.endpoint = options.manual || null;
    this.api = options.identity.url.replace(/\/$/, '') + '/api/v1';
  }
  enqueue(fn) {
    const next = this.serial.then(fn);
    this.serial = next.catch(() => {});
    return next;
  }
  unregister() {
    return this.enqueue(async () => {
      clearTimeout(this.timer);
      this.registered = false;
      const { publish, request, identity, key } = this.options;
      await publish();
      const remove = ROUTES.remove_direct_endpoint;
      if (this.endpoint)
        await request(this.api + remove.path, {
          token: identity.token,
          method: remove.method,
          signal: AbortSignal.timeout(3000),
          body: { endpoint: this.endpoint, signing_key: key },
        }).catch(() => {});
      this.endpoint = null;
    });
  }
  async renew(endpoint, attemptSignal) {
    const { request, identity, key, signal } = this.options;
    const add = ROUTES.register_direct_endpoint;
    const result = await request(this.api + add.path, {
      token: identity.token,
      method: add.method,
      signal: attemptSignal ? AbortSignal.any([signal, attemptSignal]) : signal,
      body: { endpoint, signing_key: key },
    });
    if (result?.registered !== true) throw Error('Instance did not register the direct endpoint.');
    const seconds = Number(result.expires_in) || 180;
    return Math.max(10000, Math.min(600000, (seconds * 1000) / 3));
  }
  retry(delay) {
    this.timer = setTimeout(() => void this.register().catch(() => {}), delay);
  }
  /** @param {AbortSignal} [attemptSignal] */
  register(attemptSignal) {
    return this.enqueue(async () => {
      clearTimeout(this.timer);
      if (this.closed || !this.endpoint || attemptSignal?.aborted) return;
      try {
        const delay = await this.renew(this.endpoint, attemptSignal);
        if (this.closed) return;
        this.registered = true;
        this.lastError = null;
        this.retry(delay);
      } catch (error) {
        if (this.closed) return;
        this.registered = false;
        this.lastError = failureReason(error, 'Direct delivery registration failed.');
        this.retry(30000);
        throw error;
      } finally {
        await this.options.publish();
      }
    });
  }
  /** @param {import('./cloudflare-tunnel.mjs').TunnelState} [tunnelState] @returns {import('./cloudflare-tunnel.mjs').TunnelState} */
  state(tunnelState) {
    if (this.closed) return 'stopped';
    if (this.registered) return 'ready';
    if (this.options.manual) return 'retrying';
    return tunnelState || 'starting';
  }
  /** @returns {DirectStatus} */
  status(tunnel) {
    return {
      configured: true,
      mode: this.options.manual ? 'endpoint' : 'cloudflare-tunnel',
      available: this.registered,
      state: this.state(tunnel?.state),
      endpoint: this.registered ? this.endpoint : null,
      last_error: this.registered ? null : (tunnel?.lastError ?? this.lastError),
    };
  }
}
async function verifyTunnel({
  base,
  attemptSignal,
  controller,
  fetchImpl,
  probe,
  healthPath,
  registration,
}) {
  for (let n = 0; n < 8; n++) {
    const combined = AbortSignal.any([controller.signal, attemptSignal, AbortSignal.timeout(2500)]);
    try {
      const res = await fetchImpl(base + healthPath, { redirect: 'error', signal: combined });
      if (res.ok && (await res.text()) === probe) {
        attemptSignal.throwIfAborted();
        controller.signal.throwIfAborted();
        registration.endpoint = base + '/openrelay/direct';
        await registration.register(attemptSignal);
        attemptSignal.throwIfAborted();
        return;
      }
    } catch {}
    controller.signal.throwIfAborted();
    attemptSignal.throwIfAborted();
    await pause(500, AbortSignal.any([controller.signal, attemptSignal]));
  }
  throw Error('Tunnel did not reach the signed receiver.');
}

async function startReceiver({ identity, env, root, onWork }) {
  const port = localPort(env);
  // A receiver incarnation has its own key, so a stale host cannot remove its successor.
  const key = randomBytes(32).toString('hex');
  await writeState(join(root, 'direct-key.json'), {
    url: identity.url,
    principal_id: identity.principal_id,
    key,
  });
  const probe = randomBytes(24).toString('hex'),
    healthPath = '/openrelay/health/' + probe;
  const server = await listenForHints({ port, env, probe, healthPath, key, identity, onWork });
  return { server, probe, healthPath, key };
}
function ingress(registration, getTunnel, close) {
  return {
    configured: true,
    get available() {
      return registration.registered;
    },
    get endpoint() {
      return registration.endpoint;
    },
    get state() {
      return registration.state(getTunnel()?.state);
    },
    get status() {
      return registration.status(getTunnel());
    },
    close,
  };
}
function openTunnel({
  tunnelFactory = startQuickTunnel,
  server,
  root,
  env,
  controller,
  fetchImpl = fetch,
  probe,
  healthPath,
  registration,
}) {
  return tunnelFactory({
    origin:
      'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port,
    root,
    env,
    signal: controller.signal,
    onReady: (base, attemptSignal) =>
      verifyTunnel({
        base,
        attemptSignal,
        controller,
        fetchImpl,
        probe,
        healthPath,
        registration,
      }),
    onUnavailable: () => registration.unregister(),
  });
}
/**
 * Serves signed direct hints and keeps the endpoint registered; each valid hint calls onWork.
 * @param {{ identity: import('./native-runtime.mjs').Identity, root: string, env?: NodeJS.ProcessEnv, onWork: () => unknown,
 *   request: typeof import('./client-transport.mjs').requestJSON, signal?: AbortSignal, fetchImpl?: typeof fetch, tunnelFactory?: typeof startQuickTunnel }} options
 * @returns {Promise<DirectIngress>}
 */
export async function startDirect(options) {
  const { identity, root, env = process.env, onWork, request, signal } = options;
  const manual = env.OPENRELAY_DIRECT_URL,
    configured = Boolean(manual) || env.OPENRELAY_TUNNEL !== 'off';
  if (!configured) return disableDirect(root);
  if (signal?.aborted)
    return { configured, available: false, state: 'disabled', close: async () => {} };
  const receiver = await startReceiver({ identity, env, root, onWork });
  const { server, key } = receiver;
  /** @type {ReturnType<typeof startQuickTunnel>|undefined} */ let tunnel;
  /** @type {Promise<void>|undefined} */ let closing;
  const controller = new AbortController();
  const abort = () => void close();
  /** @returns {Promise<void>} */
  async function publish() {
    await writeState(join(root, 'direct-state.json'), registration.status(tunnel)).catch(() => {});
  }
  const registration = new EndpointRegistration({
    identity,
    key,
    manual,
    request,
    signal: controller.signal,
    publish,
  });
  function close() {
    if (closing) return closing;
    registration.closed = true;
    controller.abort();
    clearTimeout(registration.timer);
    signal?.removeEventListener('abort', abort);
    closing = (async () => {
      await tunnel?.close();
      await registration.unregister();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await publish();
    })();
    return closing;
  }
  if (manual) await registration.register().catch(() => {});
  else
    tunnel = openTunnel({
      ...receiver,
      root,
      env,
      controller,
      registration,
      tunnelFactory: options.tunnelFactory,
      fetchImpl: options.fetchImpl,
    });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) await close();
  await publish();
  return ingress(registration, () => tunnel, close);
}

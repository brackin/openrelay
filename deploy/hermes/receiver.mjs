// @ts-check
// Host adapter only: OpenRelay remains the durable mailbox and the authority for ACKs.
import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, mkdir, chmod } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const MAX_BODY = 65536,
  REPLAY_MS = 300000;

/**
 * The receiver's private configuration file. `webhook_secret` never leaves this process.
 * @typedef {{ webhook_secret: string, callback_url: string, port?: number, openrelay_profile: string, relay_profile?: string,
 *   state_path: string, cwd: string, cli_argv: string[], timeout_ms?: number }} ReceiverConfig
 * @typedef {(config: ReceiverConfig, options: { signal: AbortSignal }) => Promise<unknown>} Runner
 * @typedef {{ attempts: number, next_at: number, subscription_id: string | null, refresh_at: number }} QueueState
 */

/** @param {string} code */
const safeError = (code) => Object.assign(new Error(code), { code });
/** @param {unknown} secret */
function secretBytes(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))
    throw safeError('invalid_webhook_secret');
  const bytes = Buffer.from(secret.slice(6), 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== secret.slice(6))
    throw safeError('invalid_webhook_secret');
  return bytes;
}
/** @param {Headers} headers @param {string} raw @param {string} secret @param {number} [now] */
export function verifyWebhook(headers, raw, secret, now = Date.now()) {
  const id = headers.get('webhook-id'),
    stamp = headers.get('webhook-timestamp');
  if (
    !/^[A-Za-z0-9_-]{1,160}$/.test(id ?? '') ||
    !/^\d{1,12}$/.test(stamp ?? '') ||
    Math.abs(now - Number(stamp) * 1000) > REPLAY_MS
  )
    return false;
  const expected = createHmac('sha256', secretBytes(secret))
    .update(`${id}.${stamp}.${raw}`)
    .digest();
  return (headers.get('webhook-signature') ?? '').split(' ').some((value) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(value)) return false;
    const signature = Buffer.from(value.slice(3), 'base64');
    return signature.length === expected.length && timingSafeEqual(signature, expected);
  });
}

export class WakeQueue {
  /** @param {string} path */
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,received_at INTEGER NOT NULL,completed_at INTEGER);
      CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,subscription_id TEXT,refresh_at INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO state(id) VALUES(1);`);
  }
  /** @param {string} id @param {number} now */
  enqueue(id, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Preserve unprocessed work; bound completed replay history to a day.
      this.db
        .prepare('DELETE FROM events WHERE completed_at IS NOT NULL AND received_at<?')
        .run(now - 86400000);
      if (this.db.prepare('SELECT 1 FROM events WHERE id=?').get(id)) {
        this.db.exec('COMMIT');
        return false;
      }
      if (
        /** @type {{ n: number }} */ (this.db.prepare('SELECT COUNT(*) AS n FROM events').get())
          .n >= 10000
      )
        throw safeError('queue_full');
      const inserted =
        this.db.prepare('INSERT OR IGNORE INTO events(id,received_at) VALUES(?,?)').run(id, now)
          .changes > 0;
      if (inserted) this.db.prepare('UPDATE state SET next_at=MIN(next_at,?) WHERE id=1').run(now);
      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** The newest unprocessed event's sequence, or null when none is waiting. @returns {number | null} */
  pending() {
    return /** @type {{ through: number | null }} */ (
      this.db.prepare('SELECT MAX(seq) AS through FROM events WHERE completed_at IS NULL').get()
    ).through;
  }
  /** @returns {QueueState} */
  state() {
    return /** @type {QueueState} */ (this.db.prepare('SELECT * FROM state WHERE id=1').get());
  }
  /** @param {number} through @param {number} now */
  complete(through, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE events SET completed_at=? WHERE seq<=? AND completed_at IS NULL')
        .run(now, through);
      this.db.prepare('UPDATE state SET attempts=0,next_at=0 WHERE id=1').run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** @param {number} now */
  fail(now) {
    const attempts = Math.min(this.state().attempts + 1, 20);
    this.db
      .prepare('UPDATE state SET attempts=?,next_at=? WHERE id=1')
      .run(attempts, now + Math.min(900000, 30000 * 2 ** (attempts - 1)));
  }
  /** @param {string} id @param {number} refreshAt */
  subscribed(id, refreshAt) {
    this.db
      .prepare('UPDATE state SET subscription_id=?,refresh_at=? WHERE id=1')
      .run(id, refreshAt);
  }
  close() {
    this.db.close();
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// A model run reports when it finished, its ACK count and what is left pending.
/** @param {Record<string, any>} result */
const finishedRun = (result) =>
  !!result.model_finished_at &&
  Number.isInteger(result.acknowledged) &&
  (typeof result.pending_after === 'boolean' || Number.isSafeInteger(result.pending_after));
// Without a model run, the mailbox was empty before and after.
/** @param {Record<string, any>} result */
const emptyRun = (result) =>
  result.pending_count === 0 && [undefined, false, 0].includes(result.pending_after);
/** @param {unknown} result */
const validListenerResult = (result) =>
  isRecord(result) &&
  result.success === true &&
  typeof result.model_started === 'boolean' &&
  !result.awaiting_processing &&
  (result.model_started ? finishedRun(result) : emptyRun(result));
// Exit zero / a printed final answer is not evidence of mailbox handling.
/** @param {string} output */
function listenerResult(output) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw safeError('invalid_listener_result');
  }
  if (!validListenerResult(result)) throw safeError('invalid_listener_result');
  if (
    result.pending_after === true ||
    (typeof result.pending_after === 'number' && result.pending_after > 0)
  )
    throw safeError('mailbox_still_pending');
  return result;
}

// The configured argv is an operator-owned array, never a shell or callback input.
/**
 * @param {Pick<ReceiverConfig, 'cli_argv' | 'cwd' | 'openrelay_profile' | 'timeout_ms'>} config
 * @param {{ signal?: AbortSignal, env?: NodeJS.ProcessEnv }} [options]
 */
export function runListener(config, { signal, env = process.env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(config.cli_argv[0], config.cli_argv.slice(1), {
      cwd: config.cwd,
      env: { ...env, OPENRELAY_CONFIG: config.openrelay_profile, OPENRELAY_TUNNEL: 'off' },
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    });
    let output = '',
      bytes = 0,
      stopped = false,
      /** @type {NodeJS.Timeout | undefined} */ killTimer;
    /** @param {NodeJS.Signals} signal */
    const signalGroup = (signal) => {
      if (child.pid)
        try {
          process.kill(-child.pid, signal);
        } catch {}
    };
    const stopGroup = () => {
      signalGroup('SIGTERM');
      killTimer ??= setTimeout(() => signalGroup('SIGKILL'), 5000);
      killTimer.unref();
    };
    const terminate = () => {
      stopped = true;
      stopGroup();
    };
    const timer = setTimeout(terminate, config.timeout_ms ?? 1020000);
    timer.unref();
    signal?.addEventListener('abort', terminate, { once: true });
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY) terminate();
      else output += chunk;
    });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', terminate);
    };
    child.once('error', () => {
      cleanup();
      reject(safeError('listener_unavailable'));
    });
    // A runtime can leave tool descendants behind even after exiting normally.
    // Reap this invocation's group, never a separately supervised daemon.
    child.once('exit', stopGroup);
    child.once('close', (code) => {
      signalGroup('SIGKILL');
      cleanup();
      if (code !== 0 || stopped || bytes > MAX_BODY) return reject(safeError('listener_failed'));
      try {
        resolveRun(listenerResult(output));
      } catch (error) {
        reject(error);
      }
    });
    if (signal?.aborted) terminate();
  });
}

const CALLBACK_PATH = '/atlas/receiver';
/** @param {URL} url */
const validCallback = (url) =>
  url.protocol === 'https:' &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  !url.port &&
  url.pathname === CALLBACK_PATH;
/** @param {unknown} argv */
const validArgv = (argv) =>
  Array.isArray(argv) &&
  argv.length === 4 &&
  argv.every((value) => typeof value === 'string' && !/[\0\r\n]/.test(value)) &&
  isAbsolute(argv[0]) &&
  isAbsolute(argv[1]) &&
  argv[2] === 'listen' &&
  argv[3] === 'run';
/** @param {ReceiverConfig} config */
function validateReceiverConfig(config) {
  secretBytes(config.webhook_secret);
  if (!validCallback(new URL(config.callback_url))) throw safeError('invalid_callback_url');
  const port = config.port ?? 19845;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw safeError('invalid_port');
  if (
    ![config.openrelay_profile, config.state_path, config.cwd].every(
      (value) => typeof value === 'string' && isAbsolute(value),
    ) ||
    !validArgv(config.cli_argv)
  )
    throw safeError('invalid_listener_config');
}

/** @param {import('node:http').ServerResponse} res @param {number} status */
const reply = (res, status) => void res.writeHead(status).end();
// Reads at most MAX_BODY bytes, answering 413 itself (and returning null) beyond that.
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
async function readWebhookBody(req, res) {
  const declared = req.headers['content-length'];
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) {
    reply(res, 413);
    return null;
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  req.setTimeout(5000, () => req.destroy());
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      reply(res, 413);
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
/** @param {any} body */
const isChallenge = (body) =>
  body.type === 'verification' &&
  typeof body.challenge === 'string' &&
  /^[A-Za-z0-9_-]{16,128}$/.test(body.challenge);
/** @param {any} body @param {Headers} headers */
const isInboxReady = (body, headers) =>
  body.name === 'inbox.ready' &&
  body.eventId === headers.get('webhook-id') &&
  /^evt_[A-Za-z0-9_-]+$/.test(body.eventId) &&
  Number.isSafeInteger(body.data?.pending_count) &&
  body.data.pending_count >= 1 &&
  Number.isSafeInteger(body.data.latest_sequence) &&
  body.data.latest_sequence >= 1 &&
  /^msg_[A-Za-z0-9_]+$/.test(body.data.latest_message_id ?? '');

// The agent's own OpenRelay profile: an HTTPS origin, its agent ID and access key.
/** @param {string} path */
async function readProfile(path) {
  const profile = JSON.parse(await readFile(path, 'utf8'));
  const origin = new URL(profile.url);
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    !/^agt_[A-Za-z0-9_]+$/.test(profile.principal_id ?? '') ||
    typeof profile.token !== 'string' ||
    !profile.token
  )
    throw safeError('invalid_profile');
  return { profile, origin };
}
/**
 * @param {ReceiverConfig} config @param {{ token: string }} profile @param {AbortSignal} signal
 * @returns {RequestInit}
 */
const subscribeRequest = (config, profile, signal) => ({
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  headers: {
    Authorization: 'Bearer ' + profile.token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'events/subscribe',
    params: {
      name: 'inbox.ready',
      arguments: {},
      delivery: { mode: 'webhook', url: config.callback_url, secret: config.webhook_secret },
      ttlMs: 86400000,
    },
  }),
});
/** @param {Response} response @param {() => number} clock */
async function readSubscription(response, clock) {
  if (!response.ok) throw safeError('subscription_failed');
  const raw = await response.text();
  if (Buffer.byteLength(raw) > MAX_BODY) throw safeError('subscription_failed');
  const result = JSON.parse(raw).result,
    expires = Date.parse(result?.refreshBefore);
  if (
    !/^sub_[a-f0-9]{64}$/.test(result?.id ?? '') ||
    !Number.isFinite(expires) ||
    expires <= clock() + 10000
  )
    throw safeError('invalid_subscription');
  return { id: result.id, expires };
}

/**
 * One receiver process: its callback server, durable queue, runs and subscription renewal.
 * createReceiver() exposes only a narrow view of it; the configuration stays private.
 */
class Receiver {
  /** Resolves restartRequired. Only shutDownForRestart() calls it, after closing. */
  #resolveRestartRequired = () => {};
  /**
   * @param {ReceiverConfig} config @param {WakeQueue} queue
   * @param {{ fetchImpl: typeof fetch, runner: Runner, clock: () => number, log: (code: string) => void }} dependencies
   */
  constructor(config, queue, { fetchImpl, runner, clock, log }) {
    this.config = config;
    this.queue = queue;
    this.fetchImpl = fetchImpl;
    this.runner = runner;
    this.clock = clock;
    this.log = log;
    this.closed = false;
    /** @type {Promise<void> | null} */ this.running = null;
    /** @type {Promise<void> | null} */ this.renewal = null;
    /** @type {NodeJS.Timeout | undefined} */ this.timer = undefined;
    /** @type {NodeJS.Timeout | undefined} */ this.renewalTimer = undefined;
    /** Resolves once this process must exit so systemd restarts its whole cgroup. @type {Promise<void>} */
    this.restartRequired = new Promise((resolveRestart) => {
      this.#resolveRestartRequired = resolveRestart;
    });
    this.controller = new AbortController();
    this.server = createServer((req, res) => this.handle(req, res));
    this.server.headersTimeout = 5000;
    this.server.requestTimeout = 5000;
    this.server.maxConnections = 32;
  }
  schedule() {
    clearTimeout(this.timer);
    if (!this.closed && !this.running && this.queue.pending() !== null)
      this.timer = setTimeout(
        () => {
          void this.drain();
        },
        Math.max(0, this.queue.state().next_at - this.clock()),
      );
  }
  async drain() {
    const { queue } = this;
    if (
      this.closed ||
      this.running ||
      queue.pending() === null ||
      queue.state().next_at > this.clock()
    )
      return;
    // pending() was just checked to be non-null.
    this.running = this.handleInbox(/** @type {number} */ (queue.pending()));
    try {
      await this.running;
    } finally {
      this.running = null;
      this.schedule();
    }
  }
  /** @param {number} through */
  async handleInbox(through) {
    try {
      await this.runner(this.config, { signal: this.controller.signal });
      this.queue.complete(through, this.clock());
      this.log('atlas_inbox_handled');
    } catch (error) {
      if (this.closed) return;
      // A signal accepted during a completed turn may be the mail the final probe found.
      // Keep enqueue's immediate deadline for that newer batch. With no newer sequence,
      // pending mail (including a replay of the same event) gets normal backoff.
      const finishedWithMail = error?.code === 'mailbox_still_pending';
      if (!finishedWithMail || (this.queue.pending() ?? 0) <= through)
        this.queue.fail(this.clock());
      this.log('atlas_inbox_retry_scheduled');
      // Hermes' one-shot client can detach from a still-running gateway.
      // Only a confirmed finished turn may retry within this process. For
      // uncertainty, persist backoff, then let systemd stop the whole Atlas
      // cgroup (including its gateway) before another model can start.
      if (!finishedWithMail) this.shutDownForRestart();
    }
  }
  /**
   * Closes the receiver, stops its timers and aborts the current run, then resolves
   * restartRequired so main() exits. Never resolve restartRequired any other way: without the
   * close and abort, a scheduled drain could start a second model run before systemd stops the
   * cgroup.
   */
  shutDownForRestart() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.renewalTimer);
    this.controller.abort();
    this.log('atlas_runtime_restart_required');
    this.#resolveRestartRequired();
  }
  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async handle(req, res) {
    try {
      if (this.closed) return reply(res, 503);
      if (req.method !== 'POST' || req.url !== CALLBACK_PATH) return reply(res, 404);
      const raw = await readWebhookBody(req, res);
      if (raw === null) return;
      const headers = new Headers(
        /** @type {[string, string][]} */ (
          Object.entries(req.headers).filter(([, value]) => typeof value === 'string')
        ),
      );
      if (!verifyWebhook(headers, raw, this.config.webhook_secret, this.clock()))
        return reply(res, 403);
      this.accept(res, JSON.parse(raw), headers);
    } catch (error) {
      if (!res.headersSent) res.writeHead(error.code === 'queue_full' ? 503 : 400);
      res.end();
    }
  }
  // A signed delivery: answer its verification challenge, or durably queue inbox.ready.
  /** @param {import('node:http').ServerResponse} res @param {any} body @param {Headers} headers */
  accept(res, body, headers) {
    if (isChallenge(body)) {
      res
        .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ challenge: body.challenge }));
      return;
    }
    if (!isInboxReady(body, headers)) return reply(res, 400);
    this.queue.enqueue(body.eventId, this.clock());
    // FULL-synchronous SQLite commit precedes acceptance, including during a run.
    reply(res, 202);
    this.schedule();
  }
  async subscribe() {
    if (this.closed) return;
    if (this.renewal) return this.renewal;
    this.renewal = (async () => {
      clearTimeout(this.renewalTimer);
      try {
        await this.renewSubscription();
      } catch {
        if (!this.closed) this.retrySubscription();
      } finally {
        this.renewal = null;
      }
    })();
    return this.renewal;
  }
  async renewSubscription() {
    const { queue, clock } = this;
    const { profile, origin } = await readProfile(this.config.openrelay_profile);
    const response = await this.fetchImpl(
      new URL('/mcp', origin),
      subscribeRequest(this.config, profile, this.controller.signal),
    );
    const subscription = await readSubscription(response, clock);
    queue.subscribed(subscription.id, clock() + Math.floor((subscription.expires - clock()) * 0.8));
    this.log('atlas_subscription_ready');
    this.renewalTimer = setTimeout(
      () => {
        void this.subscribe();
      },
      Math.max(1000, queue.state().refresh_at - clock()),
    );
  }
  retrySubscription() {
    this.log('atlas_subscription_retry_scheduled');
    this.renewalTimer = setTimeout(() => {
      void this.subscribe();
    }, 30000);
  }
  /** @param {{ subscribe?: boolean, reconcile?: boolean }} [options] */
  async start({ subscribe: shouldSubscribe = true, reconcile = true } = {}) {
    const { server, queue } = this;
    /** @type {Promise<void>} */
    const listening = new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(this.config.port ?? 19845, '127.0.0.1', ok);
    });
    await listening;
    // A callback may have exhausted OpenRelay's retries while this host was down.
    // One durable startup check repairs that gap; ordinary operation stays
    // event-driven, and an existing failed wake keeps its retry deadline.
    if (reconcile && queue.pending() === null)
      queue.enqueue('startup_' + randomUUID(), this.clock());
    this.schedule();
    if (shouldSubscribe) await this.subscribe();
    return server.address();
  }
  async close() {
    const { server } = this;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.renewalTimer);
    this.controller.abort();
    server.closeAllConnections();
    if (server.listening) await new Promise((ok) => server.close(() => ok(undefined)));
    await Promise.allSettled([this.running, this.renewal]);
    this.queue.close();
  }
}

/**
 * A receiver for one validated configuration. Its methods work detached, as in
 * `process.once('SIGTERM', receiver.close)`, and the configuration (with its webhook secret)
 * stays private.
 * @param {ReceiverConfig} config
 * @param {{ fetchImpl?: typeof fetch, runner?: Runner, clock?: () => number, log?: (code: string) => void }} [dependencies]
 */
export async function createReceiver(
  config,
  {
    fetchImpl = fetch,
    runner = runListener,
    clock = Date.now,
    log = (code) => console.log(JSON.stringify({ code })),
  } = {},
) {
  if (config.relay_profile && !config.openrelay_profile)
    config = { ...config, openrelay_profile: config.relay_profile };
  validateReceiverConfig(config);
  await mkdir(dirname(config.state_path), { recursive: true, mode: 0o700 });
  const queue = new WakeQueue(config.state_path);
  await chmod(config.state_path, 0o600);
  const receiver = new Receiver(config, queue, { fetchImpl, runner, clock, log });
  return {
    server: receiver.server,
    queue,
    drain: () => receiver.drain(),
    subscribe: () => receiver.subscribe(),
    restartRequired: receiver.restartRequired,
    /** @param {{ subscribe?: boolean, reconcile?: boolean }} [options] */
    start: (options) => receiver.start(options),
    close: () => receiver.close(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  let receiver;
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    receiver = await createReceiver(config);
    let stopping;
    const stop = () => (stopping ??= receiver.close());
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    void receiver.restartRequired.then(async () => {
      process.exitCode = 1;
      await stop();
    });
    await receiver.start();
  } catch {
    await receiver?.close();
    console.error(
      'Atlas receiver could not start. Check its private configuration and service paths.',
    );
    process.exitCode = 1;
  }
}

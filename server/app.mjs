// @ts-check
// Node HTTP adapter for the shared handler: wires SQLite, assets, wake and event services,
// aborts long pickups on disconnect, and owns graceful shutdown.
import { Server } from 'node:http';
import { mkdir, chmod } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { migrate, openDatabase } from './sqlite.mjs';
import { publicAssets } from './assets.mjs';
import { NativeWakeDispatcher } from './wake-dispatcher.mjs';
import { McpEventsService } from './mcp-events.mjs';
import { AgentEventsService, BrowserEventsService } from './sse-hub.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
/** @param {import('node:http').IncomingMessage} request @returns {Promise<Buffer>} */
function readBody(request) {
  return new Promise((resolveBody, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    /** @param {Buffer} chunk */
    const data = (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        request.off('data', data);
        request.resume();
        reject(Object.assign(new Error('Request is too large.'), { status: 413 }));
      } else chunks.push(chunk);
    };
    request.on('data', data);
    request.once('end', () => resolveBody(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
/** The public URL as a bare HTTP(S) origin; plain HTTP only on loopback. @param {string} publicUrl */
function publicOrigin(publicUrl) {
  const origin = new URL(publicUrl);
  if (
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !['http:', 'https:'].includes(origin.protocol)
  )
    throw new Error(
      'OPENRELAY_PUBLIC_URL must be an HTTP(S) origin without a path or credentials.',
    );
  if (origin.protocol === 'http:' && !LOOPBACK.includes(origin.hostname))
    throw new Error('Use HTTPS for a public server; terminate TLS at your reverse proxy.');
  return origin;
}
/** A private, migrated database. @param {string} databasePath @param {string} migrationsDirectory */
async function openStorage(databasePath, migrationsDirectory) {
  const path = resolve(databasePath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const database = openDatabase(path);
  try {
    await chmod(path, 0o600);
    migrate(database, resolve(migrationsDirectory));
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

/** @param {string} message @param {number} status */
const httpError = (message, status) => Object.assign(new Error(message), { status });
/** @param {string} path */
const pickup = (path) => path === '/api/v1/receiver/next' || path === '/api/v1/receiver/next/';

// The request body has finished before the wait starts. Only the response's
// close event can distinguish a live waiter from a disconnected one.
/** @param {Outgoing} outgoing */
function disconnectSignal(outgoing) {
  const controller = new AbortController();
  const closed = () => {
    if (!outgoing.writableFinished) controller.abort();
  };
  if (outgoing.closed) closed();
  else outgoing.once('close', closed);
  return controller.signal;
}

/**
 * A fetch Request for a same-origin path, with a body of at most 64 KiB.
 * @param {import('node:http').IncomingMessage} incoming @param {URL} origin @param {Outgoing} outgoing
 */
async function toRequest(incoming, origin, outgoing) {
  if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//'))
    throw httpError('Invalid request URL.', 400);
  const url = new URL(incoming.url, origin);
  if (url.origin !== origin.origin) throw httpError('Invalid request URL.', 400);
  // Fetch cannot represent TRACE.
  if (incoming.method === 'TRACE') throw httpError('Method not allowed.', 405);
  if (Number(incoming.headers['content-length']) > 65536) {
    incoming.resume();
    throw httpError('Request is too large.', 413);
  }
  const bytes = await readBody(incoming);
  return new Request(url, {
    method: incoming.method,
    headers: requestHeaders(incoming.headers),
    signal: pickup(url.pathname) ? disconnectSignal(outgoing) : undefined,
    body:
      ['GET', 'HEAD'].includes(/** @type {string} */ (incoming.method)) || !bytes.length
        ? undefined
        : bytes,
  });
}
/** @param {import('node:http').IncomingHttpHeaders} raw */
function requestHeaders(raw) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  return headers;
}
/**
 * @typedef {import('node:http').ServerResponse} Outgoing
 * @param {Response} response
 * @param {{ incoming: import('node:http').IncomingMessage, outgoing: Outgoing }} exchange
 * @param {Set<Outgoing>} streams
 */
async function writeResponse(response, { incoming, outgoing }, streams) {
  if (outgoing.destroyed) {
    await response.body?.cancel();
    return;
  }
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers)
    if (name !== 'set-cookie') outgoing.setHeader(name, value);
  const cookies = response.headers.getSetCookie();
  if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
  if (isEventStream(response, incoming.method)) await streamEvents(response, outgoing, streams);
  else
    outgoing.end(
      incoming.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()),
    );
}
/** @param {Response} response @param {string | undefined} method */
const isEventStream = (response, method) =>
  response.headers.get('Content-Type')?.startsWith('text/event-stream') &&
  response.body &&
  method !== 'HEAD';
/** @param {Response} response @param {Outgoing} outgoing @param {Set<Outgoing>} streams */
async function streamEvents(response, outgoing, streams) {
  streams.add(outgoing);
  outgoing.flushHeaders();
  try {
    // isEventStream() checked that the response has a body.
    const body = /** @type {import('node:stream/web').ReadableStream} */ (response.body);
    // Let the hub's bounded event queue absorb backpressure. Node's default
    // read-ahead would pull thousands of frames while the response waits for drain.
    await pipeline(Readable.fromWeb(body, { highWaterMark: 0 }), outgoing);
  } finally {
    streams.delete(outgoing);
  }
}
const errorCodes = new Map([
  [400, 'invalid_request'],
  [405, 'method_not_allowed'],
  [413, 'body_too_large'],
]);
/** @param {any} error */
const errorStatus = (error) =>
  Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 500;
/** @param {Outgoing} outgoing @param {any} error */
function writeError(outgoing, error) {
  if (outgoing.destroyed || outgoing.headersSent) {
    outgoing.destroy();
    return;
  }
  const status = errorStatus(error),
    requestId = randomUUID();
  outgoing.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-Id': requestId,
    ...(status === 413 ? { Connection: 'close' } : {}),
  });
  outgoing.end(
    JSON.stringify({
      error: {
        code: errorCodes.get(status) ?? 'server_error',
        message: status < 500 ? error.message : 'Server is unavailable.',
        request_id: requestId,
      },
    }),
  );
}

/** Work a response leaves running. It still owns storage until it settles. */
function backgroundTasks() {
  /** @type {Set<Promise<unknown>>} */
  const background = new Set();
  const context = {
    /** @param {unknown} value */
    waitUntil(value) {
      const task = Promise.resolve(value);
      background.add(task);
      void task.then(
        () => background.delete(task),
        () => {
          background.delete(task);
          console.warn(JSON.stringify({ code: 'background_task_failed' }));
        },
      );
    },
  };
  return { background, context };
}
class DrainingServer extends Server {
  /** @type {Set<Outgoing>} */
  responses = new Set();

  // Node's close() also calls this method. Its idle sweep can destroy a socket
  // after end() but before a buffered or pipelined reply reaches the client.
  closeIdleConnections() {
    for (const response of this.responses) if (response.writableEnded) return;
    super.closeIdleConnections();
  }
}

/**
 * @param {(incoming: import('node:http').IncomingMessage, outgoing: Outgoing) => Promise<void>} handleRequest
 * @param {Set<Promise<void>>} handlers
 */
function trackedServer(handleRequest, handlers) {
  /** @this {Outgoing} */
  function responseClosed() {
    server.responses.delete(this);
    if (!server.listening) server.closeIdleConnections();
  }
  const server = new DrainingServer((incoming, outgoing) => {
    server.responses.add(outgoing);
    outgoing.on('close', responseClosed);
    // A disconnected socket can close before its asynchronous worker finishes.
    // Track the worker itself so shutdown cannot release its database early.
    const handling = handleRequest(incoming, outgoing);
    handlers.add(handling);
    void handling.then(
      () => {
        handlers.delete(handling);
      },
      () => {
        handlers.delete(handling);
        outgoing.destroy();
      },
    );
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  return server;
}
/** How long a stop waits for a connection that never finishes its request. */
const CLOSE_GRACE_MS = 3000;
// Stop admission immediately, then keep storage open until both existing
// HTTP requests and callback workers have finished using it.
/**
 * @param {{ server: import('node:http').Server, browsers: BrowserEventsService, agentEvents: AgentEventsService,
 *   streams: Set<Outgoing>, wake: NativeWakeDispatcher, events: McpEventsService, handlers: Set<Promise<void>>,
 *   background: Set<Promise<unknown>>, database: import('node:sqlite').DatabaseSync }} running
 */
function shutdown({
  server,
  browsers,
  agentEvents,
  streams,
  wake,
  events,
  handlers,
  background,
  database,
}) {
  /** @type {Promise<void>} */
  const closedServer = new Promise((resolveClose, reject) =>
    server.close((error) =>
      error && /** @type {NodeJS.ErrnoException} */ (error).code !== 'ERR_SERVER_NOT_RUNNING'
        ? reject(error)
        : resolveClose(),
    ),
  );
  // server.close() stops Node's own request timeouts, so a silent connection would hold it open.
  const cutoff = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
  const closedBrowsers = browsers.close();
  const closedAgents = agentEvents.close();
  for (const stream of streams) stream.destroy();
  return Promise.allSettled([
    closedServer,
    wake.close(),
    events.close(),
    closedBrowsers,
    closedAgents,
  ]).then(async (results) => {
    clearTimeout(cutoff);
    await Promise.allSettled(handlers);
    // Push work must not delay the HTTP response, but still owns storage
    // until it settles. Drain tasks added by other background tasks too.
    while (background.size) await Promise.allSettled(background);
    database.close();
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  });
}

// An ACK can unblock a queued message in the same conversation. Wake the
// held request without sending another delivery hint to SSE clients.
/**
 * @param {AgentEventsService} hub
 * @param {(principal: string) => void} notify
 * @param {{ pause:()=>void, resume:()=>void }} [observer]
 */
function receiverWait(hub, notify, observer) {
  return {
    notify,
    /** @param {string} principal @param {AbortSignal} signal @param {number} timeoutMs */
    wait(principal, signal, timeoutMs) {
      observer?.pause();
      const pending = hub.wait(principal, signal, timeoutMs);
      return observer ? pending.finally(observer.resume) : pending;
    },
  };
}

/**
 * Runs the shared worker for one HTTP request and writes its reply.
 * @param {{ worker: Worker, environment: any, context: unknown, origin: URL, streams: Set<Outgoing> }} parts
 */
function requestHandler({ worker, environment, context, origin, streams }) {
  const writeCount = environment.DB.prepare('SELECT total_changes() AS count');
  const working = environment.DB.prepare('SELECT revision AS count FROM working_revision');
  // Includes writes made by MCP tools and first agent-read receipts. Idle
  // browser reads, unchanged INSERT OR IGNORE statements and idle receiver lease
  // renewals produce no browser hint.
  /** @param {Request} request @param {Outgoing} outgoing */
  async function respond(request, outgoing) {
    const path = new URL(request.url).pathname;
    const next = pickup(path);
    const changes = path === '/api/v1/receiver/lease' ? working : writeCount;
    let before = changes.get().count;
    let observed = false;
    const publishChanges = () => {
      if ((next && observed) || changes.get().count !== before)
        environment.BROWSER_EVENTS.invalidate();
    };
    try {
      // Only attach a close observer to requests that actually read agent mail.
      const onMessageRead = () => {
        if (observed) return;
        observed = true;
        const closed = () => {
          if (!outgoing.writableFinished)
            console.warn(JSON.stringify({ code: 'response_aborted_after_read' }));
        };
        if (outgoing.closed) closed();
        else outgoing.once('close', closed);
      };
      const env = { ...environment, onMessageRead };
      // Publish any Team enrollment before waiting. Start counting again on
      // wake so an idle timeout never reports another request's writes.
      if (next)
        env.RECEIVER_WAIT = receiverWait(
          environment.AGENT_EVENTS,
          environment.RECEIVER_WAIT.notify,
          {
            pause: publishChanges,
            resume() {
              before = changes.get().count;
            },
          },
        );
      return await worker.fetch(request, env, context);
    } finally {
      publishChanges();
    }
  }
  /** @param {import('node:http').IncomingMessage} incoming @param {Outgoing} outgoing */
  return async function handleRequest(incoming, outgoing) {
    try {
      const response = await respond(await toRequest(incoming, origin, outgoing), outgoing);
      await writeResponse(response, { incoming, outgoing }, streams);
    } catch (error) {
      writeError(outgoing, error);
    }
  };
}

/**
 * @typedef {{ fetch(request: Request, env: any, context: unknown): Promise<Response> }} Worker
 * @typedef {import('./outbox.mjs').Options & { autoStart?: boolean }} ServiceOptions
 */
/**
 * The HTTP server, storage and wake and event services for one instance. `close()` stops
 * admission, then releases storage once every request and background task has finished.
 * @param {{ worker: Worker, databasePath: string, setupSecret: string | undefined, publicUrl: string,
 *   assetsDirectory: string, migrationsDirectory: string, releaseRevision?: string, wakeOptions?: ServiceOptions,
 *   eventsOptions?: ServiceOptions, browserEventsOptions?: object, agentEventsOptions?: object }} options
 */
export async function createApplication({
  worker,
  databasePath,
  setupSecret,
  releaseRevision,
  publicUrl,
  assetsDirectory,
  migrationsDirectory,
  wakeOptions = {},
  eventsOptions = {},
  browserEventsOptions = {},
  agentEventsOptions = {},
}) {
  const origin = publicOrigin(publicUrl);
  if (typeof setupSecret !== 'string' || setupSecret.length < 24)
    throw new Error('SETUP_SECRET must contain at least 24 characters.');
  const database = await openStorage(databasePath, migrationsDirectory);
  const wake = new NativeWakeDispatcher(database, wakeOptions);
  const events = new McpEventsService(database, eventsOptions);
  const browsers = new BrowserEventsService(browserEventsOptions);
  const agentEvents = new AgentEventsService(agentEventsOptions);
  /** @type {Set<Outgoing>} */
  const streams = new Set();
  const environment = {
    DB: database,
    SETUP_SECRET: setupSecret,
    RELEASE_REVISION: releaseRevision,
    NATIVE_WAKE: wake,
    MCP_EVENTS: events,
    BROWSER_EVENTS: browsers,
    AGENT_EVENTS: agentEvents,
    RECEIVER_WAIT: receiverWait(agentEvents, (principal) => {
      agentEvents.notifyWaiters(principal);
      // The write already committed. One failed hint must not hide a successful
      // ACK or prevent the other queue from rechecking its own durable state.
      for (const queue of [wake, events]) {
        try {
          queue.onSettlement(principal);
        } catch {
          console.warn(JSON.stringify({ code: 'wake_settlement_hint_failed' }));
        }
      }
    }),
    ASSETS: publicAssets(assetsDirectory),
  };
  /** @type {Set<Promise<void>>} */
  const handlers = new Set();
  const { background, context } = backgroundTasks();
  const handleRequest = requestHandler({ worker, environment, context, origin, streams });
  const server = trackedServer(handleRequest, handlers);
  if (wakeOptions.autoStart !== false) wake.start();
  if (eventsOptions.autoStart !== false) events.start();
  /** @type {Promise<void> | undefined} */
  let closing;
  const services = { server, database, wake, events, browsers, agentEvents };
  const running = { ...services, streams, handlers, background };
  return { ...services, close: () => (closing ??= shutdown(running)) };
}

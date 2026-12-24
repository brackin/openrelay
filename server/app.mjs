// @ts-check
// Node HTTP adapter for the shared handler: serves allowlisted public assets and starts wake and
// event services.
// Builds the env bindings (DB, NATIVE_WAKE, MCP_EVENTS, BROWSER_EVENTS, ASSETS); owns graceful
// close.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, mkdir, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import downloadAliases from './download-aliases.json' with { type: 'json' };
import { migrate, openDatabase } from './sqlite.mjs';
import { NativeWakeDispatcher } from './wake-dispatcher.mjs';
import { McpEventsService } from './mcp-events.mjs';
import { BrowserEventsService } from './browser-events.mjs';
import { AgentEventsService } from './agent-events.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
/** @type {Record<string, string>} */
const types = {
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.tgz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.md': 'text/plain; charset=utf-8',
};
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

// Nested files are limited to generated JS/CSS bundles and maintained public
// references/avatars. Never serve arbitrary folders or configuration files.
const GENERATED_ASSET = /^assets\/[a-z0-9-]{1,80}\.[a-f0-9]{12}\.(?:js|css)$/;
const SERVED_ASSETS = [
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  GENERATED_ASSET,
  /^avatars\/(?:dots|grok|muse)\.svg$/,
  /^references\/(?:automation|identity-persistence|installation|messaging|command-line|http|tasks)\.md$/,
];
// Existing installation links still resolve to the matching package identity.
const previousDownloads = new Map(Object.entries(downloadAliases));
const notFound = () => new Response('Not found.', { status: 404 });
// Prefer Brotli on a tie. Explicit refusals override a wildcard, and an older
// build can fall back to its next available encoding without compressing on demand.
const variants = [
  { encoding: 'br', suffix: '.br' },
  { encoding: 'gzip', suffix: '.gz' },
];
/** @param {string | null} header */
function acceptedVariants(header) {
  if (!header) return [];
  const weights = new Map();
  for (const part of header.split(',')) {
    const match =
      /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(
        part,
      );
    if (match) weights.set(match[1].toLowerCase(), Number(match[2] ?? 1));
  }
  const score = (encoding) => weights.get(encoding) ?? weights.get('*') ?? 0;
  return variants
    .filter(
      ({ encoding }) => score(encoding) > 0 && score(encoding) >= (weights.get('identity') ?? 0),
    )
    .sort((a, b) => score(b.encoding) - score(a.encoding));
}
/** @param {string} path @param {string | null} header */
async function readAsset(path, header) {
  for (const { encoding, suffix } of acceptedVariants(header)) {
    try {
      return { bytes: await readFile(path + suffix), encoding };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { bytes: await readFile(path), encoding: undefined };
}
/** @param {Request} request @param {string} assetsDirectory */
async function serveAsset(request, assetsDirectory) {
  if (!['GET', 'HEAD'].includes(request.method))
    return new Response('Method not allowed.', { status: 405 });
  const pathname = new URL(request.url).pathname;
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!SERVED_ASSETS.some((pattern) => pattern.test(name))) return notFound();
  const filename = name.includes('.') ? name : name + '.html';
  const extension = filename.slice(filename.lastIndexOf('.'));
  if (!types[extension]) return notFound();
  try {
    const path = join(assetsDirectory, previousDownloads.get(filename) ?? filename);
    const immutable = GENERATED_ASSET.test(name);
    const kind = { type: types[extension], immutable };
    const { bytes, encoding } = await readAsset(
      path,
      immutable ? request.headers.get('Accept-Encoding') : null,
    );
    return assetResponse(request, bytes, { ...kind, encoding });
  } catch (error) {
    if (['ENOENT', 'EISDIR'].includes(error.code)) return notFound();
    throw error;
  }
}
// Content-hashed bundles never change under one name, so browsers keep them. Everything
// else revalidates with a content ETag: an unchanged file costs a 304, not a download.
/**
 * @param {Request} request @param {Buffer} bytes
 * @param {{ type: string, immutable: boolean, encoding?: string }} kind
 */
function assetResponse(request, bytes, { type, immutable, encoding }) {
  const etag = '"' + createHash('sha256').update(bytes).digest('base64url').slice(0, 27) + '"';
  const headers = {
    'Content-Type': type,
    ...(immutable ? { Vary: 'Accept-Encoding' } : {}),
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: etag,
  };
  if (etagMatches(request.headers.get('If-None-Match'), etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : bytes, { headers });
}
// A compressing proxy may weaken the tag or add an encoding suffix; both name the same bytes.
/** @param {string | null} header @param {string} etag */
const etagMatches = (header, etag) =>
  header?.split(',').some(
    (tag) =>
      tag
        .trim()
        .replace(/^W\//, '')
        .replace(/-(?:gzip|zstd|br)"$/, '"') === etag,
  );

/** @param {string} message @param {number} status */
const httpError = (message, status) => Object.assign(new Error(message), { status });
/**
 * A fetch Request for a same-origin path, with a body of at most 64 KiB.
 * @param {import('node:http').IncomingMessage} incoming @param {URL} origin
 */
async function toRequest(incoming, origin) {
  if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//'))
    throw httpError('Invalid request URL.', 400);
  const url = new URL(incoming.url, origin);
  if (url.origin !== origin.origin) throw httpError('Invalid request URL.', 400);
  if (Number(incoming.headers['content-length']) > 65536) {
    incoming.resume();
    throw httpError('Request is too large.', 413);
  }
  const bytes = await readBody(incoming);
  return new Request(url, {
    method: incoming.method,
    headers: requestHeaders(incoming.headers),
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
    await pipeline(Readable.fromWeb(body), outgoing);
  } finally {
    streams.delete(outgoing);
  }
}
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
  const status = errorStatus(error);
  outgoing.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(status === 413 ? { Connection: 'close' } : {}),
  });
  outgoing.end(
    JSON.stringify({
      error: {
        code: status === 413 ? 'body_too_large' : 'server_error',
        message: status < 500 ? error.message : 'Server is unavailable.',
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
/**
 * @param {(incoming: import('node:http').IncomingMessage, outgoing: Outgoing) => Promise<void>} handleRequest
 * @param {Set<Promise<void>>} handlers
 */
function trackedServer(handleRequest, handlers) {
  const server = createServer((incoming, outgoing) => {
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
    await Promise.allSettled(handlers);
    // Push work must not delay the HTTP response, but still owns storage
    // until it settles. Drain tasks added by other background tasks too.
    while (background.size) await Promise.allSettled(background);
    database.close();
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  });
}

// Receiver lease/direct renewals never alter browser-visible state.
const INTERNAL_AGENT_ROUTES = new Set(['/api/v1/receiver/lease', '/api/v1/receiver/direct']);
/**
 * Runs the shared worker for one HTTP request and writes its reply.
 * @param {{ worker: Worker, environment: any, context: unknown, origin: URL, streams: Set<Outgoing> }} parts
 */
function requestHandler({ worker, environment, context, origin, streams }) {
  const writeCount = environment.DB.prepare('SELECT total_changes() AS count');
  // Includes writes made by MCP tools and first agent-read receipts. Idle
  // browser reads, unchanged INSERT OR IGNORE statements and receiver lease
  // renewals produce no browser hint.
  /** @param {Request} request */
  async function respond(request) {
    const before = writeCount.get().count;
    try {
      return await worker.fetch(request, environment, context);
    } finally {
      if (
        writeCount.get().count !== before &&
        !INTERNAL_AGENT_ROUTES.has(new URL(request.url).pathname)
      )
        environment.BROWSER_EVENTS.invalidate();
    }
  }
  /** @param {import('node:http').IncomingMessage} incoming @param {Outgoing} outgoing */
  return async function handleRequest(incoming, outgoing) {
    try {
      const response = await respond(await toRequest(incoming, origin));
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
 *   assetsDirectory: string, migrationsDirectory: string, wakeOptions?: ServiceOptions,
 *   eventsOptions?: ServiceOptions, browserEventsOptions?: object, agentEventsOptions?: object }} options
 */
export async function createApplication({
  worker,
  databasePath,
  setupSecret,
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
    NATIVE_WAKE: wake,
    MCP_EVENTS: events,
    BROWSER_EVENTS: browsers,
    AGENT_EVENTS: agentEvents,
    ASSETS: { fetch: (/** @type {Request} */ request) => serveAsset(request, assetsDirectory) },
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
  const running = {
    server,
    browsers,
    agentEvents,
    streams,
    wake,
    events,
    handlers,
    background,
    database,
  };
  return {
    server,
    database,
    wake,
    events,
    browsers,
    agentEvents,
    close: () => (closing ??= shutdown(running)),
  };
}

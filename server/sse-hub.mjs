// @ts-check
// Shared body-free SSE invalidation hub for browser and agent streams: per-principal & global
// connection caps, burst debouncing, heartbeat token revalidation, backpressure eviction and
// drained shutdown. Carries no message data; clients reconcile through the normal APIs.
const encoder = new TextEncoder();
/** @param {string} event */
const frame = (event) => encoder.encode(`event: ${event}\ndata: {}\n\n`);

/**
 * @typedef {{ principal: string, token: string, controller: any, closed: boolean }} SseClient
 * @typedef {{ unauthorized: string, limit: string, unavailable: string }} SseMessages
 * @typedef {{ heartbeatMs?: number, debounceMs?: number, firstChangeMs?: number,
 *   maxConnections?: number, maxPerPrincipal?: number, queueSize?: number }} SseHubOptions
 * @typedef {{ maxPerPrincipal: number, eventName: string, messages: SseMessages }} SseStream
 */

export class SseHub {
  /** @param {SseHubOptions & SseStream} options */
  constructor({
    heartbeatMs = 20000,
    debounceMs = 64,
    firstChangeMs = 8,
    maxConnections = 128,
    maxPerPrincipal,
    queueSize = 8,
    eventName,
    messages,
  }) {
    this.options = {
      heartbeatMs,
      debounceMs,
      firstChangeMs,
      maxConnections,
      maxPerPrincipal,
      queueSize,
    };
    this.eventName = eventName;
    this.messages = messages;
    /** @type {Set<SseClient>} */ this.clients = new Set();
    /** @type {Map<string, Set<SseClient>>} */ this.byPrincipal = new Map();
    /** @type {Map<string, { authorize: () => boolean | Promise<boolean>, clients: Set<SseClient> }>} */
    this.groups = new Map();
    /** @type {Set<string>} */ this.dirty = new Set();
    /** @type {Map<string, number>} */ this.lastNotify = new Map();
    this.dirtyAll = false;
    this.lastBroadcast = -Infinity;
    this.closed = false;
    this.heartbeatDue = false;
    /** @type {Promise<void> | null} */ this.pending = null;
    /** @type {NodeJS.Timeout | null} */ this.timer = null;
    /** @type {NodeJS.Timeout | null} */ this.heartbeat = null;
  }

  /** @param {string} principal */
  connectionCount(principal) {
    return this.byPrincipal.get(principal)?.size ?? 0;
  }

  /** @param {string} principal */
  atCapacity(principal) {
    return (
      this.clients.size >= this.options.maxConnections ||
      this.connectionCount(principal) >= this.options.maxPerPrincipal
    );
  }
  /** @param {SseClient} client @param {() => boolean | Promise<boolean>} authorize */
  register(client, authorize) {
    this.clients.add(client);
    const peers = this.byPrincipal.get(client.principal) ?? new Set();
    peers.add(client);
    this.byPrincipal.set(client.principal, peers);
    const group = this.groups.get(client.token) ?? { authorize, clients: new Set() };
    group.clients.add(client);
    this.groups.set(client.token, group);
    this.write(client, 'ready');
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      this.heartbeatDue = true;
      void this.flush();
    }, this.options.heartbeatMs);
    this.heartbeat.unref?.();
  }
  /** @param {string} principal @param {string} token @param {() => boolean | Promise<boolean>} authorize */
  async connect(principal, token, authorize) {
    if (this.closed) return this.unavailable();
    if (!(await authorize()))
      return Response.json(
        { error: { code: 'unauthorized', message: this.messages.unauthorized } },
        { status: 401 },
      );
    if (this.closed) return this.unavailable();
    if (this.atCapacity(principal))
      return Response.json(
        { error: { code: 'stream_limit', message: this.messages.limit } },
        { status: 429, headers: { 'Retry-After': '30' } },
      );
    /** @type {SseClient} */
    const client = { principal, token, controller: null, closed: false };
    const stream = new ReadableStream(
      {
        start: (controller) => {
          client.controller = controller;
        },
        cancel: () => this.remove(client),
      },
      { highWaterMark: this.options.queueSize },
    );
    this.register(client, authorize);
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      },
    });
  }

  unavailable() {
    return Response.json(
      { error: { code: 'realtime_unavailable', message: this.messages.unavailable } },
      { status: 503 },
    );
  }

  stopIdleTimers() {
    clearTimeout(/** @type {NodeJS.Timeout} */ (this.timer));
    this.timer = null;
    clearInterval(/** @type {NodeJS.Timeout} */ (this.heartbeat));
    this.heartbeat = null;
    this.dirty.clear();
    this.dirtyAll = this.heartbeatDue = false;
    this.lastBroadcast = -Infinity;
  }
  /** @param {SseClient} client */
  detach(client) {
    this.clients.delete(client);
    const peers = this.byPrincipal.get(client.principal);
    peers?.delete(client);
    if (peers && !peers.size) {
      this.byPrincipal.delete(client.principal);
      this.dirty.delete(client.principal);
      this.lastNotify.delete(client.principal);
    }
    const group = this.groups.get(client.token);
    group?.clients.delete(client);
    if (group && !group.clients.size) this.groups.delete(client.token);
  }
  /** @param {SseClient} client @param {string} [finalEvent] */
  remove(client, finalEvent) {
    if (client.closed) return;
    if (finalEvent && client.controller.desiredSize > 0)
      client.controller.enqueue(frame(finalEvent));
    client.closed = true;
    this.detach(client);
    try {
      client.controller.close();
    } catch {
      /* Cancellation already closed the stream. */
    }
    if (!this.clients.size) this.stopIdleTimers();
  }

  /** @param {SseClient} client @param {string} event */
  write(client, event) {
    if (client.closed) return;
    if (client.controller.desiredSize <= 0) {
      this.remove(client);
      return;
    }
    client.controller.enqueue(frame(event));
  }

  /** @param {boolean} burst */
  schedule(burst) {
    if (this.pending || this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.flush();
      },
      burst ? this.options.debounceMs : this.options.firstChangeMs,
    );
    this.timer.unref?.();
  }

  invalidate() {
    if (this.closed || !this.clients.size) return;
    const now = Date.now();
    const burst = now - this.lastBroadcast < 2 * this.options.debounceMs;
    this.lastBroadcast = now;
    this.dirtyAll = true;
    this.schedule(burst);
  }

  /** @param {string[]} recipients */
  notify(recipients) {
    if (this.closed || !this.clients.size || !recipients.length) return;
    const now = Date.now();
    let added = false,
      burst = false;
    for (const id of recipients) {
      if (!this.byPrincipal.has(id)) continue;
      added = true;
      if (now - (this.lastNotify.get(id) ?? -Infinity) < 2 * this.options.debounceMs) burst = true;
      this.lastNotify.set(id, now);
      this.dirty.add(id);
    }
    if (added) this.schedule(burst);
  }

  hasPending() {
    return this.dirtyAll || this.dirty.size > 0 || this.heartbeatDue;
  }

  /**
   * @param {{ authorize: () => boolean | Promise<boolean>, clients: Set<SseClient> }} group
   * @param {{ all: boolean, dirty: Set<string>, heartbeat: boolean }} batch
   */
  async deliverGroup(group, { all, dirty, heartbeat }) {
    const targets = [...group.clients].filter((c) => all || heartbeat || dirty.has(c.principal));
    if (!targets.length) return;
    let authorized;
    try {
      authorized = await group.authorize();
    } catch {
      for (const client of targets) this.remove(client);
      return;
    }
    for (const client of targets) {
      if (this.closed) this.remove(client);
      else if (!authorized) this.remove(client, 'unauthorized');
      else this.write(client, all || dirty.has(client.principal) ? this.eventName : 'heartbeat');
    }
  }

  flush() {
    if (this.pending) return this.pending;
    clearTimeout(/** @type {NodeJS.Timeout} */ (this.timer));
    this.timer = null;
    if (this.closed || !this.hasPending()) return Promise.resolve();
    const run = (async () => {
      do {
        const batch = {
          all: this.dirtyAll,
          dirty: new Set(this.dirty),
          heartbeat: this.heartbeatDue,
        };
        this.dirty.clear();
        this.dirtyAll = this.heartbeatDue = false;
        await Promise.all(
          [...this.groups.values()].map((group) => this.deliverGroup(group, batch)),
        );
      } while (!this.closed && this.hasPending());
    })();
    this.pending = run;
    void run
      .finally(() => {
        if (this.pending === run) this.pending = null;
        if (!this.closed && this.clients.size && this.hasPending()) this.schedule(true);
      })
      .catch(() => {});
    return run;
  }

  async close() {
    this.closed = true;
    clearTimeout(/** @type {NodeJS.Timeout} */ (this.timer));
    this.timer = null;
    clearInterval(/** @type {NodeJS.Timeout} */ (this.heartbeat));
    this.heartbeat = null;
    for (const client of this.clients) this.remove(client);
    await this.pending;
  }
}

export class BrowserEventsService extends SseHub {
  /** @param {SseHubOptions} [options] */
  constructor(options = {}) {
    super({
      maxPerPrincipal: 8,
      ...options,
      eventName: 'change',
      messages: {
        unauthorized: 'Your session has ended. Sign in again.',
        limit: 'Too many live browser connections. Use periodic refresh.',
        unavailable: 'Live updates are restarting. Use periodic refresh.',
      },
    });
  }
}

export class AgentEventsService extends SseHub {
  /** @param {SseHubOptions} [options] */
  constructor(options = {}) {
    super({
      maxPerPrincipal: 4,
      ...options,
      eventName: 'inbox',
      messages: {
        unauthorized: 'Access key is invalid, expired, or revoked.',
        limit: 'Too many live receiver connections. Use periodic checks.',
        unavailable: 'Live receiver updates are restarting. Use periodic checks.',
      },
    });
  }
}

// @ts-check
// Shared body-free SSE invalidation hub for browser and agent streams: per-principal & global
// connection caps, burst debouncing, heartbeat token revalidation, backpressure eviction and
// drained shutdown. Held agent pickups share the caps and yield between broadcast batches.
const encoder = new TextEncoder();
/** @param {string} event */
const frame = (event) => encoder.encode(`event: ${event}\ndata: {}\n\n`);

/**
 * @typedef {{ principal: string, token: string, authorize: () => boolean | Promise<boolean>,
 *   controller: ReadableStreamDefaultController<Uint8Array>, closed: boolean }} SseClient
 * @typedef {{ unauthorized: string, limit: string, unavailable: string }} SseMessages
 * @typedef {{ heartbeatMs?: number, debounceMs?: number, firstChangeMs?: number,
 *   maxConnections?: number, maxPerPrincipal?: number, queueSize?: number }} SseHubOptions
 * @typedef {{ maxPerPrincipal: number, eventName: string, messages: SseMessages }} SseStream
 */

/** @param {SseClient} client */
const queueFull = (client) => (client.controller.desiredSize ?? 0) <= 0;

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

  /** @param {string} principal @param {number} [held] */
  atCapacity(principal, held = 0) {
    return (
      this.clients.size + held >= this.options.maxConnections ||
      this.connectionCount(principal) >= this.options.maxPerPrincipal
    );
  }
  /** @param {SseClient} client */
  register(client) {
    this.clients.add(client);
    const peers = this.byPrincipal.get(client.principal) ?? new Set();
    peers.add(client);
    this.byPrincipal.set(client.principal, peers);
    this.write(client, 'ready');
    if (this.heartbeat || client.closed) return;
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
    let client;
    const stream = new ReadableStream(
      {
        start: (controller) => {
          client = { principal, token, authorize, controller, closed: false };
          this.register(client);
        },
        cancel: () => this.detach(client),
      },
      { highWaterMark: this.options.queueSize },
    );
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
    client.closed = true;
    this.clients.delete(client);
    const peers = this.byPrincipal.get(client.principal);
    peers?.delete(client);
    if (peers && !peers.size) {
      this.byPrincipal.delete(client.principal);
      this.dirty.delete(client.principal);
      this.lastNotify.delete(client.principal);
    }
    if (!this.clients.size) this.stopIdleTimers();
  }
  /** @param {SseClient} client @param {string} [finalEvent] */
  remove(client, finalEvent) {
    if (client.closed) return;
    this.detach(client);
    if (!this.closed && queueFull(client)) {
      // close() leaves queued frames waiting for drain. Failing the stalled
      // reader also frees the HTTP socket if the client never reads again.
      client.controller.error(new Error('Event queue is full.'));
      return;
    }
    if (finalEvent) client.controller.enqueue(frame(finalEvent));
    client.controller.close();
  }

  /** @param {SseClient} client @param {string} event */
  write(client, event) {
    if (client.closed) return;
    if (queueFull(client)) {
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
   * @param {SseClient[]} targets
   * @param {{ all: boolean, dirty: Set<string> }} batch
   */
  async deliverGroup(targets, { all, dirty }) {
    let authorized;
    try {
      authorized = await targets[0].authorize();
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
          dirty: this.dirty,
          heartbeat: this.heartbeatDue,
        };
        this.dirty = new Set();
        this.dirtyAll = this.heartbeatDue = false;
        // Only broadcasts and heartbeats need every connection. Snapshot the
        // selected streams before awaiting one authorization per token.
        const targets =
          batch.all || batch.heartbeat
            ? this.clients
            : [...batch.dirty].flatMap((id) => [...(this.byPrincipal.get(id) ?? [])]);
        const groups = Map.groupBy(targets, (client) => client.token);
        await Promise.all(Array.from(groups.values(), (group) => this.deliverGroup(group, batch)));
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
    this.stopIdleTimers();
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

/** @typedef {'work' | 'closed' | 'timeout' | 'busy'} WaitResult */
/** @typedef {(result:WaitResult)=>void} FinishWait */
const pickupBatch = 4;

export class AgentEventsService extends SseHub {
  /** @type {Map<string, Set<FinishWait>>} */
  waiters = new Map();
  /** @type {Set<FinishWait>} */
  deferred = new Set();
  /** @type {(() => void) | null} */
  cancelPickups = null;
  waiting = 0;

  /** @param {string} principal */
  connectionCount(principal) {
    return super.connectionCount(principal) + (this.waiters.get(principal)?.size ?? 0);
  }

  /** @param {string} principal */
  atCapacity(principal) {
    return super.atCapacity(principal, this.waiting);
  }

  // Register before yielding. The hint has no payload and the API rechecks the
  // credential and durable mailbox after waking, before claiming any work.
  /** @param {string} principal @param {AbortSignal} signal @param {number} timeoutMs
   * @returns {Promise<WaitResult>} */
  wait(principal, signal, timeoutMs) {
    if (this.closed || signal.aborted) return Promise.resolve('closed');
    if (!(timeoutMs > 0)) return Promise.resolve('timeout');
    if (this.atCapacity(principal)) return Promise.resolve('busy');
    return new Promise((resolve) => {
      const group = this.waiters.get(principal) ?? new Set();
      /** @param {WaitResult} result */
      const finish = (result) => {
        if (!group.delete(finish)) return;
        this.deferred.delete(finish);
        this.waiting--;
        if (!group.size) this.waiters.delete(principal);
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const abort = () => finish('closed');
      const timer = setTimeout(() => finish('timeout'), Math.min(timeoutMs, 20000));
      timer.unref?.();
      signal.addEventListener('abort', abort, { once: true });
      group.add(finish);
      this.waiters.set(principal, group);
      this.waiting++;
    });
  }

  /** @param {string} principal */
  notifyWaiters(principal) {
    const group = this.waiters.get(principal);
    if (group) for (const finish of group) finish('work');
  }

  // Each resumed pickup runs a synchronous SQLite transaction. Give the
  // sender and earlier pickups a turn to finish their responses in between.
  schedulePickups() {
    if (this.cancelPickups || !this.deferred.size) return;
    const timer = setImmediate(() => {
      this.cancelPickups = null;
      let count = 0;
      for (const finish of this.deferred) {
        finish('work');
        if (++count === pickupBatch) break;
      }
      this.schedulePickups();
    });
    this.cancelPickups = () => clearImmediate(timer);
  }

  /** @param {string[]} recipients */
  notify(recipients) {
    if (!this.waiting) return super.notify(recipients);
    // The first waiting agent still wakes inline, including on a targeted
    // send. Queue exact waits so duplicate hints coalesce and a later request
    // for the same principal cannot inherit a cancelled or settled wake.
    let first = true;
    for (const id of recipients) {
      const group = this.waiters.get(id);
      if (!group) continue;
      if (first) this.notifyWaiters(id);
      else for (const finish of group) this.deferred.add(finish);
      first = false;
    }
    this.schedulePickups();
    super.notify(recipients);
  }

  close() {
    this.cancelPickups?.();
    this.cancelPickups = null;
    for (const group of this.waiters.values()) for (const finish of group) finish('closed');
    return super.close();
  }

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

// @ts-check
// Browser invalidation event stream (SSE): connection limits, heartbeats and debounced change
// signals.
// It carries no message data; browsers refetch through the normal APIs.
const encoder = new TextEncoder();
/** @param {string} event */
const frame = (event) => encoder.encode(`event: ${event}\ndata: {}\n\n`);

// This is an invalidation stream, not a second message store. Reconnecting
// browsers reconcile through /browser/changes and the normal bounded APIs.
export class BrowserEventsService {
  constructor({
    heartbeatMs = 20000,
    debounceMs = 64,
    firstChangeMs = 8,
    maxConnections = 128,
    maxPerPrincipal = 8,
    queueSize = 8,
  } = {}) {
    this.options = {
      heartbeatMs,
      debounceMs,
      firstChangeMs,
      maxConnections,
      maxPerPrincipal,
      queueSize,
    };
    this.clients = new Set();
    this.groups = new Map();
    this.closed = false;
    this.dirty = false;
    this.heartbeatDue = false;
    this.lastChange = -Infinity;
    /** @type {Promise<void> | null} */ this.pending = null;
    // clearTimeout() and clearInterval() ignore null, but Node's types reject it, so the calls
    // below cast these fields.
    /** @type {NodeJS.Timeout | null} */ this.timer = null;
    /** @type {NodeJS.Timeout | null} */ this.heartbeat = null;
  }

  async connect(principal, token, authorize) {
    if (this.closed) return this.unavailable();
    if (!(await authorize()))
      return Response.json(
        { error: { code: 'unauthorized', message: 'Your session has ended. Sign in again.' } },
        { status: 401 },
      );
    if (this.closed) return this.unavailable();
    if (
      this.clients.size >= this.options.maxConnections ||
      [...this.clients].filter((client) => client.principal === principal).length >=
        this.options.maxPerPrincipal
    )
      return Response.json(
        {
          error: {
            code: 'stream_limit',
            message: 'Too many live browser connections. Use periodic refresh.',
          },
        },
        { status: 429, headers: { 'Retry-After': '30' } },
      );
    // start() sets the controller before the stream is returned.
    /** @type {{ principal: string, token: string, controller: any, closed: boolean }} */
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
    this.clients.add(client);
    if (!this.groups.has(token)) this.groups.set(token, { authorize, clients: new Set() });
    this.groups.get(token).clients.add(client);
    this.write(client, 'ready');
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        this.heartbeatDue = true;
        void this.flush();
      }, this.options.heartbeatMs);
      this.heartbeat.unref?.();
    }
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
      {
        error: {
          code: 'realtime_unavailable',
          message: 'Live updates are restarting. Use periodic refresh.',
        },
      },
      { status: 503 },
    );
  }

  remove(client, finalEvent) {
    if (client.closed) return;
    if (finalEvent && client.controller.desiredSize > 0)
      client.controller.enqueue(frame(finalEvent));
    client.closed = true;
    this.clients.delete(client);
    const group = this.groups.get(client.token);
    group?.clients.delete(client);
    if (group && !group.clients.size) this.groups.delete(client.token);
    try {
      client.controller.close();
    } catch {
      /* Cancellation already closed the stream. */
    }
    if (!this.clients.size) {
      clearTimeout(/** @type {NodeJS.Timeout} */ (this.timer));
      this.timer = null;
      clearInterval(/** @type {NodeJS.Timeout} */ (this.heartbeat));
      this.heartbeat = null;
      this.dirty = this.heartbeatDue = false;
      this.lastChange = -Infinity;
    }
  }

  write(client, event) {
    if (client.closed) return;
    // Never accumulate an unbounded backlog for a suspended or slow browser.
    // Closing is safe: the next ready frame triggers full reconciliation.
    if (client.controller.desiredSize <= 0) {
      this.remove(client);
      return;
    }
    client.controller.enqueue(frame(event));
  }

  invalidate() {
    if (this.closed || !this.clients.size) return;
    // An isolated change goes out quickly. During a burst, give the browser time to
    // finish its reads. Never move an existing deadline when another write arrives.
    const now = Date.now();
    const burst = now - this.lastChange < 2 * this.options.debounceMs;
    this.lastChange = now;
    this.dirty = true;
    if (!this.pending && !this.timer) {
      this.timer = setTimeout(
        () => {
          this.timer = null;
          void this.flush();
        },
        burst ? this.options.debounceMs : this.options.firstChangeMs,
      );
      this.timer.unref?.();
    }
  }

  flush() {
    if (this.pending) return this.pending;
    clearTimeout(/** @type {NodeJS.Timeout} */ (this.timer));
    this.timer = null;
    if (this.closed || (!this.dirty && !this.heartbeatDue)) return Promise.resolve();
    const run = (async () => {
      do {
        const event = this.dirty ? 'change' : 'heartbeat';
        this.dirty = this.heartbeatDue = false;
        // Tabs sharing one session share its authorization check. Nothing here
        // polls messages; the heartbeat exists for liveness and session expiry.
        await Promise.all(
          [...this.groups.values()].map(async (group) => {
            let authorized;
            try {
              authorized = await group.authorize();
            } catch {
              for (const client of group.clients) this.remove(client);
              return;
            }
            for (const client of group.clients) {
              if (this.closed) this.remove(client);
              else if (!authorized) this.remove(client, 'unauthorized');
              else this.write(client, event);
            }
          }),
        );
      } while (!this.closed && (this.dirty || this.heartbeatDue));
    })();
    this.pending = run;
    void run
      .finally(() => {
        if (this.pending === run) this.pending = null;
        // A request can invalidate after the loop's last check but before this
        // promise settles. Give that trailing change its own coalesced broadcast.
        if (!this.closed && this.clients.size && (this.dirty || this.heartbeatDue))
          this.invalidate();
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

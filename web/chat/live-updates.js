// @ts-check
// Browser live-update transport: invalidation events, batching, heartbeat and status.
const NOOP = () => {};
// The host already batches writes. Fold notifications arriving within half a 60 Hz frame.
const BATCH_DELAY = 8;
const CONNECT_TIMEOUT = 10000;
const HEARTBEAT_TIMEOUT = 45000;
// When several reasons arrive in one batch, the screen hears the strongest.
const PRIORITY = { change: 0, ready: 1, resume: 2 };
/**
 * @typedef {keyof typeof PRIORITY} LiveReason
 * @typedef {'stopped' | 'connecting' | 'healthy' | 'unavailable' | 'paused' | 'offline'} LiveState
 * @typedef {{ state: LiveState, healthy: boolean, lastEventAt: number | null }} LiveStatus
 */
/**
 * The page globals the transport uses. Tests pass a fake; the timers, clock and random fall back to the page's.
 * @typedef {{ document?: Pick<Document, 'hidden' | 'addEventListener'>, navigator?: Pick<Navigator, 'onLine'>,
 *   EventSource?: typeof EventSource, setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout,
 *   Date?: Pick<DateConstructor, 'now'>, Math?: Pick<Math, 'random'>, addEventListener?: Window['addEventListener'] }} LiveEnvironment
 */

export class LiveUpdates {
  /** @type {string | null} */ principalId = null;
  /** @type {EventSource | null} */ source = null;
  /** @type {LiveState} */ state = 'stopped';
  /** @type {number | null} */ lastEventAt = null;
  /** @type {number | null} */ retryTimer = null;
  /** @type {number | null} */ watchdog = null;
  /** @type {number | null} */ batchTimer = null;
  /** @type {LiveReason | null} */ pendingReason = null;

  generation = 0;
  failures = 0;

  /**
   * @param {{ onChange: (event: { reason: LiveReason }) => unknown, onStatus?: (status: LiveStatus) => void,
   *   onUnauthorized?: (error: Error & { status: number }) => void, environment?: LiveEnvironment }} options
   */
  constructor({ onChange, onStatus, onUnauthorized, environment = globalThis }) {
    this.environment = environment;
    this.onChange = onChange;
    this.onStatus = onStatus;
    this.onUnauthorized = onUnauthorized;
    this.setTimer = environment.setTimeout?.bind(environment) || setTimeout;
    this.clearTimer = environment.clearTimeout?.bind(environment) || clearTimeout;
    const resume = () => this.availabilityChanged();
    environment.document?.addEventListener('visibilitychange', resume);
    environment.addEventListener?.('online', resume);
    environment.addEventListener?.('offline', resume);
  }
  get paused() {
    if (!this.principalId) return 'stopped';
    if (this.environment.navigator?.onLine === false) return 'offline';
    if (this.environment.document?.hidden) return 'paused';
    return null;
  }
  status() {
    return { state: this.state, healthy: this.state === 'healthy', lastEventAt: this.lastEventAt };
  }
  /** @param {LiveState} state */
  publish(state) {
    if (state === this.state) return;
    this.state = state;
    this.onStatus?.(this.status());
  }
  closeSource() {
    this.clearTimer(this.watchdog);
    this.watchdog = null;
    const previous = this.source;
    this.source = null;
    previous?.close();
  }
  clearWork() {
    this.generation++;
    this.clearTimer(this.retryTimer);
    this.clearTimer(this.batchTimer);
    this.retryTimer = null;
    this.batchTimer = null;
    this.pendingReason = null;
    this.closeSource();
  }
  /** @param {LiveReason} reason */
  changed(reason) {
    if (this.paused) return;
    if (!this.pendingReason || PRIORITY[reason] > PRIORITY[this.pendingReason])
      this.pendingReason = reason;
    if (this.batchTimer !== null) return;
    const epoch = this.generation;
    // A fixed window also bounds the wait during continuous activity.
    this.batchTimer = this.setTimer(() => {
      if (epoch !== this.generation) return;
      this.batchTimer = null;
      const next = this.pendingReason;
      this.pendingReason = null;
      if (this.paused || !next) return;
      // Failed screen refreshes do not interrupt a healthy stream.
      try {
        Promise.resolve(this.onChange({ reason: next })).catch(NOOP);
      } catch {}
    }, BATCH_DELAY);
  }
  reconnect() {
    const epoch = this.generation;
    this.closeSource();
    this.publish('unavailable');
    // A status listener may synchronously stop or replace this connection.
    if (epoch !== this.generation || this.paused) return;
    const jitter = (this.environment.Math || Math).random();
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5) * (1 + jitter * 0.2));
    this.clearTimer(this.retryTimer);
    this.retryTimer = this.setTimer(() => {
      if (epoch !== this.generation) return;
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
  connect() {
    if (!this.principalId || this.paused || this.source) return;
    const { EventSource } = this.environment;
    if (!EventSource) return this.publish('unavailable');
    let stream;
    try {
      // The same-origin cookie authenticates the public id in the URL.
      stream = new EventSource(
        '/api/v1/browser/events?expected_principal_id=' + encodeURIComponent(this.principalId),
      );
    } catch {
      return this.reconnect();
    }
    this.source = stream;
    this.publish('connecting');
    if (this.source !== stream || this.paused) return;
    this.listen(stream);
  }
  /** @param {EventSource} stream */
  listen(stream) {
    const current = () => this.source === stream && !this.paused;
    const watch = (delay) => {
      this.clearTimer(this.watchdog);
      this.watchdog = this.setTimer(() => {
        if (current()) this.reconnect();
      }, delay);
    };
    // Only the authenticated ready frame makes the stream healthy.
    for (const event of ['ready', 'change', 'heartbeat']) {
      stream.addEventListener(event, () => {
        if (!current() || (event !== 'ready' && this.state !== 'healthy')) return;
        this.lastEventAt = (this.environment.Date || Date).now();
        watch(HEARTBEAT_TIMEOUT);
        if (event === 'heartbeat') {
          this.failures = 0;
          return;
        }
        if (event === 'ready') this.publish('healthy');
        if (current()) this.changed(event === 'ready' ? 'ready' : 'change');
      });
    }
    stream.addEventListener('unauthorized', () => {
      if (!current()) return;
      this.stop();
      this.onUnauthorized?.(
        Object.assign(new Error('Your session has ended. Sign in again.'), { status: 401 }),
      );
    });
    stream.addEventListener('error', () => {
      if (current()) this.reconnect();
    });
    watch(CONNECT_TIMEOUT);
  }
  availabilityChanged() {
    if (!this.principalId) return;
    if (this.paused) {
      this.clearWork();
      this.publish(this.paused);
    } else if (this.state === 'paused' || this.state === 'offline') {
      this.failures = 0;
      this.connect();
      this.changed('resume');
    }
  }
  stop() {
    this.principalId = null;
    this.clearWork();
    this.failures = 0;
    this.lastEventAt = null;
    this.publish('stopped');
  }
  /** @param {string} id */
  start(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
      throw new TypeError('A valid principal ID is required for live updates.');

    if (this.principalId === id) this.availabilityChanged();
    else {
      this.stop();
      this.principalId = id;
      if (this.paused) this.publish(this.paused);
      else this.connect();
    }
    return this.status();
  }
}

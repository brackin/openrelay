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

// The environment's timers, else the page's.
/** @param {LiveEnvironment} environment */
function timersOf(environment) {
  return {
    setTimer: environment.setTimeout?.bind(environment) || setTimeout,
    clearTimer: environment.clearTimeout?.bind(environment) || clearTimeout,
  };
}

// Invalidation transport only. The screen keeps its existing reconciliation and
// polling loop, using healthy to choose the fallback or periodic-check interval.
/**
 * @param {{ onChange: (event: { reason: LiveReason }) => unknown, onStatus?: (status: LiveStatus) => void,
 *   onUnauthorized?: (error: Error & { status: number }) => void, environment?: LiveEnvironment }} options
 */
export function createLiveUpdates({
  onChange,
  onStatus = NOOP,
  onUnauthorized = NOOP,
  environment = globalThis,
}) {
  const doc = environment.document,
    nav = environment.navigator;
  const { setTimer, clearTimer } = timersOf(environment);
  const now = () => (environment.Date || Date).now();
  /** @type {string | null} */ let principalId = null;
  /** @type {EventSource | null} */ let source = null;
  /** @type {LiveState} */ let state = 'stopped';
  /** @type {number | null} */ let lastEventAt = null;
  /** @type {number | null} */ let retryTimer = null;
  /** @type {number | null} */ let watchdog = null;
  /** @type {number | null} */ let batchTimer = null;
  /** @type {LiveReason | null} */ let pendingReason = null;
  let generation = 0,
    failures = 0;
  const available = () => Boolean(principalId) && !doc?.hidden && nav?.onLine !== false;
  /** @returns {LiveStatus} */
  const status = () => ({ state, healthy: state === 'healthy', lastEventAt });
  const unavailableState = () => (nav?.onLine === false ? 'offline' : 'paused');
  /** @param {LiveState} next */
  function publish(next) {
    if (state !== next) {
      state = next;
      onStatus(status());
    }
  }
  function closeSource() {
    clearTimer(watchdog);
    watchdog = null;
    const old = source;
    source = null;
    old?.close();
  }
  function clearWork() {
    clearTimer(retryTimer);
    retryTimer = null;
    clearTimer(batchTimer);
    batchTimer = null;
    pendingReason = null;
    closeSource();
  }
  /** @param {LiveReason} reason */
  function changed(reason) {
    if (!available()) return;
    if (pendingReason === null || PRIORITY[reason] > PRIORITY[pendingReason])
      pendingReason = reason;
    if (batchTimer !== null) return;
    const epoch = generation;
    // A fixed batching window bounds latency even during continuous activity.
    batchTimer = setTimer(() => {
      batchTimer = null;
      const next = /** @type {LiveReason} Set before the batch was scheduled. */ (pendingReason);
      pendingReason = null;
      if (epoch !== generation || !available()) return;
      // Screens own request errors and trailing refreshes; a rejected refresh
      // must not tear down a working stream or become an unhandled rejection.
      try {
        Promise.resolve(onChange({ reason: next })).catch(NOOP);
      } catch {
        /* The screen's polling loop remains available. */
      }
    }, BATCH_DELAY);
  }
  function reconnect(epoch) {
    if (epoch !== generation || !available()) return;
    closeSource();
    publish('unavailable');
    if (epoch !== generation || !available()) return;
    const jitter = (environment.Math || Math).random();
    const delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5) * (1 + jitter * 0.2));
    clearTimer(retryTimer);
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (epoch === generation && available()) connect();
    }, delay);
  }
  function connect() {
    if (!available() || source) return;
    if (typeof environment.EventSource !== 'function') {
      publish('unavailable');
      return;
    }
    const epoch = generation;
    let stream;
    try {
      // Only a public identity ID enters the URL. EventSource authenticates with
      // the same-origin HttpOnly cookie; private access keys never enter it.
      stream = new environment.EventSource(
        '/api/v1/browser/events?expected_principal_id=' +
          encodeURIComponent(/** @type {string} available() requires it. */ (principalId)),
      );
    } catch {
      reconnect(epoch);
      return;
    }
    source = stream;
    publish('connecting');
    if (epoch !== generation || source !== stream || !available()) return;
    const current = () => epoch === generation && source === stream && available();
    function watch(delay) {
      clearTimer(watchdog);
      watchdog = setTimer(() => {
        watchdog = null;
        if (current()) reconnect(epoch);
      }, delay);
    }
    function received() {
      lastEventAt = now();
      watch(HEARTBEAT_TIMEOUT);
    }
    // An HTTP connection alone does not prove that the session was authorized.
    // Only the authenticated ready frame makes this transport healthy.
    stream.addEventListener('ready', () => {
      if (!current()) return;
      received();
      publish('healthy');
      changed('ready');
    });
    stream.addEventListener('change', () => {
      if (!current() || state !== 'healthy') return;
      received();
      changed('change');
    });
    stream.addEventListener('heartbeat', () => {
      if (!current() || state !== 'healthy') return;
      received();
      failures = 0;
    });
    stream.addEventListener('unauthorized', () => {
      if (!current()) return;
      stop();
      onUnauthorized(
        Object.assign(new Error('Your session has ended. Sign in again.'), { status: 401 }),
      );
    });
    // Close before retrying so EventSource's automatic retry cannot compete with
    // our bounded backoff or continue while the app is hidden/offline.
    stream.addEventListener('error', () => {
      if (current()) reconnect(epoch);
    });
    watch(CONNECT_TIMEOUT);
  }
  function availabilityChanged() {
    if (!principalId) return;
    if (!available()) {
      generation++;
      clearWork();
      publish(unavailableState());
      return;
    }
    if (state === 'paused' || state === 'offline') {
      failures = 0;
      connect();
      changed('resume');
    }
  }
  function stop() {
    generation++;
    principalId = null;
    clearWork();
    failures = 0;
    lastEventAt = null;
    publish('stopped');
  }
  /** @param {string} id */
  function start(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
      throw new TypeError('A valid principal ID is required for live updates.');
    if (principalId === id) {
      availabilityChanged();
      return status();
    }
    stop();
    principalId = id;
    if (available()) connect();
    else publish(unavailableState());
    return status();
  }
  doc?.addEventListener('visibilitychange', availabilityChanged);
  environment.addEventListener?.('online', availabilityChanged);
  environment.addEventListener?.('offline', availabilityChanged);
  return { start, stop, status };
}

// @ts-check
// Poll only while the page can receive updates. Resume events bypass the poll delay.
/**
 * @typedef {{ status: 'idle' | 'offline' | 'paused' | 'syncing' | 'retrying' | 'synced', lastSyncedAt: number | null }} SyncState
 */

export class PollingScheduler {
  active = false;
  again = false;
  failed = false;
  /** @type {number | null} */ timer = null;
  /** @type {number | null} */ lastSyncedAt = null;
  /** @type {Promise<void> | null} */ cycle = null;

  /**
   * @param {{ refresh: (isCurrent: () => boolean) => Promise<unknown>, onState: (state: SyncState) => void, onUnauthorized: () => void,
   *   isVisible?: () => boolean, isOnline?: () => boolean, setTimer?: (run: () => void, delay: number) => number,
   *   clearTimer?: (timer: number | null) => void, now?: () => number, random?: () => number, baseDelay?: number }} options
   */
  constructor(options) {
    this.options = options;
    this.isOnline = options.isOnline ?? (() => navigator.onLine !== false);
    this.isVisible = options.isVisible ?? (() => !document.hidden);
    this.baseDelay = options.baseDelay ?? 30000;
    this.delay = this.baseDelay;
  }

  /** @returns {SyncState['status'] | null} */
  paused() {
    if (!this.active) return 'idle';
    if (!this.isOnline()) return 'offline';
    if (!this.isVisible()) return 'paused';
    return null;
  }
  /** @returns {SyncState} */
  snapshot() {
    const status = this.paused() ?? (this.cycle ? 'syncing' : this.failed ? 'retrying' : 'synced');
    return { status, lastSyncedAt: this.lastSyncedAt };
  }
  publish() {
    this.options.onState(this.snapshot());
  }
  cancelTimer() {
    if (this.timer === null) return;
    const clearTimer = this.options.clearTimer ?? clearTimeout;
    clearTimer(this.timer);
    this.timer = null;
  }
  schedule() {
    this.cancelTimer();
    if (this.paused() || this.cycle) return;
    const { setTimer = setTimeout, random = Math.random } = this.options;
    this.timer = setTimer(() => void this.refresh().catch(() => {}), this.delay + random() * 5000);
  }
  start() {
    this.stop();
    this.active = true;
    return this.refresh();
  }
  stop() {
    this.active = false;
    this.cycle = null;
    this.cancelTimer();
    this.lastSyncedAt = null;
    this.failed = false;
    this.delay = this.baseDelay;
    this.publish();
  }

  // Refresh callers share a promise through the trailing read. Replacing the
  // promise on stop also fences old responses, including authorization errors.
  /** @returns {Promise<void>} */
  refresh() {
    this.cancelTimer();
    if (this.paused()) {
      this.publish();
      return Promise.resolve();
    }
    if (this.cycle) {
      this.again = true;
      return this.cycle;
    }
    const work = Promise.resolve().then(() => this.poll(() => this.cycle === work));
    this.cycle = work;
    this.publish();
    return work;
  }
  /** @param {() => boolean} current */
  async poll(current) {
    try {
      do {
        if (!current() || this.paused()) return;
        this.again = false;
        await this.options.refresh(current);
        if (!current()) return;
        this.lastSyncedAt = (this.options.now ?? Date.now)();
        this.failed = false;
        this.delay = this.baseDelay;
      } while (this.again);
    } catch (error) {
      if (!current()) return;
      if (error.status === 401) {
        this.stop();
        this.options.onUnauthorized();
      } else {
        this.failed = true;
        this.delay = Math.min(this.delay * 2, 300000);
      }
      throw error;
    } finally {
      if (current()) {
        this.cycle = null;
        this.publish();
        this.schedule();
      }
    }
  }
  availabilityChanged() {
    if (this.paused()) {
      this.cancelTimer();
      this.publish();
      return;
    }
    this.delay = this.baseDelay;
    void this.refresh().catch(() => {});
  }
}

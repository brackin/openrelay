// @ts-check
// One push subscription is shared by every tab on this origin. Keep the browser
// calls, cross-tab lock and local binding together. Only browser-push.js talks to the API.
export const PREFERENCE_PREFIX = 'openrelay.browser-push.';
export const OWNER_KEY = 'openrelay.browser-push-owner';
/** Running as an installed Home Screen or desktop app. @param {any} environment @param {any} nav */
const standaloneApp = (environment, nav) =>
  environment.matchMedia?.('(display-mode: standalone)').matches || nav?.standalone === true;
/** An iPhone or iPad, including an iPad that reports a Mac. @param {any} nav */
const appleTouchDevice = (nav) =>
  /iPhone|iPad|iPod/.test(nav?.userAgent || '') ||
  (nav?.platform === 'MacIntel' && nav?.maxTouchPoints > 1);
/** Web Push needs a secure page, a service worker, PushManager and notifications. @param {any} environment @param {any} nav @param {any} permissions */
const pushAvailable = (environment, nav, permissions) =>
  Boolean(
    environment.isSecureContext && nav?.serviceWorker && environment.PushManager && permissions,
  );

const legacyKey = (key) => key.replace(/^openrelay\./, 'relay.');

export class PushDevice {
  #tail = Promise.resolve();
  #memory = new Map();
  #persistentStorage = true;
  /** @type {Promise<any> | null} */
  #registrationPromise = null;
  /** A subscribe request can outlive the attempt that made it. @type {{ key: string, promise: Promise<any> } | null} */
  #pendingSubscription = null;

  constructor(environment) {
    this.environment = environment;
    this.nav = environment.navigator;
  }
  #read(key) {
    try {
      if (this.#persistentStorage && this.environment.localStorage) {
        const storage = this.environment.localStorage;
        const value = storage.getItem(key);
        if (value !== null) return value;
        const previous = storage.getItem(legacyKey(key));
        if (previous !== null) this.#write(key, previous);
        return previous;
      }
    } catch {
      this.#persistentStorage = false;
    }
    return this.#memory.get(key) ?? null;
  }
  #write(key, value) {
    if (value === null) this.#memory.delete(key);
    else this.#memory.set(key, value);
    try {
      if (this.#persistentStorage) {
        if (value === null) this.environment.localStorage?.removeItem(key);
        else this.environment.localStorage?.setItem(key, value);
        this.environment.localStorage?.removeItem(legacyKey(key));
      }
    } catch {
      this.#persistentStorage = false; /* Private browsing can keep this session's choice in memory. */
    }
  }
  owner() {
    try {
      return JSON.parse(this.#read(OWNER_KEY));
    } catch {
      return null;
    }
  }
  support() {
    const { environment, nav } = this;
    const standalone = standaloneApp(environment, nav);
    if (appleTouchDevice(nav) && !standalone)
      return 'On iPhone or iPad, add Relay to your Home Screen, then open it there to enable notifications.';
    if (!pushAvailable(environment, nav, environment.Notification))
      return 'Browser notifications are not supported here. Use a supported browser over HTTPS.';
    return null;
  }
  enqueue(run) {
    // PushManager exposes one subscription per service worker, shared by every
    // tab. Serialize changes across pages as well as within this controller.
    const pending = this.#tail.then(() =>
      this.nav?.locks?.request ? this.nav.locks.request('openrelay-browser-push', run) : run(),
    );
    this.#tail = pending.catch(() => {});
    return pending;
  }
  async #within(promise, message, milliseconds = 15000) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = (this.environment.setTimeout || setTimeout)(
            () => reject(new Error(message)),
            milliseconds,
          );
        }),
      ]);
    } finally {
      (this.environment.clearTimeout || clearTimeout)(timer);
    }
  }
  async ready() {
    const registering = (this.#registrationPromise ||= this.nav.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .catch((error) => {
        this.#registrationPromise = null;
        throw error;
      }));
    return this.#within(
      registering.then((registration) =>
        registration.active ? registration : this.nav.serviceWorker.ready,
      ),
      'The browser is still starting notifications. Try again.',
      10000,
    );
  }
  subscriptionFor(registration) {
    return this.#within(
      registration.pushManager.getSubscription(),
      'Couldn’t check this browser’s notification connection. Try again.',
    );
  }
  clearOwner(endpoint) {
    if (this.owner()?.endpoint === endpoint) this.#write(OWNER_KEY, null);
  }
  async unsubscribe(subscription) {
    if (!subscription) return;
    const removed = await subscription.unsubscribe();
    if (removed === false) {
      const registration = await this.ready(),
        remaining = await this.subscriptionFor(registration);
      if (remaining?.endpoint === subscription.endpoint)
        throw new Error('Couldn’t turn off this browser’s subscription. Try again.');
    }
    this.clearOwner(subscription.endpoint);
  }
  applicationKey(encoded) {
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(encoded))
      throw new Error('Invalid notification configuration.');
    const bytes = Uint8Array.from(
      this.environment.atob(encoded.replace(/-/g, '+').replace(/_/g, '/')),
      (value) => value.charCodeAt(0),
    );
    if (bytes.length !== 65 || bytes[0] !== 4)
      throw new Error('Invalid notification configuration.');
    return bytes;
  }
  async subscribe(registration, key) {
    // A browser-provider request cannot be canceled. Reuse it on Retry, and
    // retire a late result unless a current attempt has claimed it. This avoids
    // both an endless disabled button and a hidden subscription after timeout.
    if (!this.#pendingSubscription) {
      const attempt = {
        key: key.join(),
        promise: registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        }),
      };
      this.#pendingSubscription = attempt;
      void attempt.promise
        .then(
          (subscription) =>
            this.enqueue(async () => {
              if (this.#pendingSubscription !== attempt) return;
              this.#pendingSubscription = null;
              // PushManager may resolve another tab's request to the same endpoint.
              // Its saved binding owns that subscription now; do not undo it.
              if (this.owner()?.endpoint === subscription.endpoint) return;
              await this.unsubscribe(subscription);
            }),
          () => {
            if (this.#pendingSubscription === attempt) this.#pendingSubscription = null;
          },
        )
        .catch(() => {});
    }
    const attempt = this.#pendingSubscription;
    const subscription = await this.#within(
      attempt.promise,
      'Your browser’s notification service didn’t respond. Check your connection and try again.',
    );
    if (this.#pendingSubscription === attempt) this.#pendingSubscription = null;
    if (attempt.key !== key.join()) {
      await this.unsubscribe(subscription);
      return this.subscribe(registration, key);
    }
    return subscription;
  }

  sameKey(subscription, expected) {
    const existing = subscription.options?.applicationServerKey;
    return !existing || new Uint8Array(existing).join() === expected.join();
  }
  preference(id) {
    return this.#read(PREFERENCE_PREFIX + id) === 'on';
  }
  setPreference(id, enabled) {
    this.#write(PREFERENCE_PREFIX + id, enabled ? 'on' : null);
  }
  boundTo(id, endpoint) {
    const current = this.owner();
    return current?.principal_id === id && current?.endpoint === endpoint;
  }
  saveOwner(id, endpoint) {
    this.#write(OWNER_KEY, JSON.stringify({ principal_id: id, endpoint }));
  }
}

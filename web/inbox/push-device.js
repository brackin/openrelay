// @ts-check
// One push subscription is shared by every tab on this origin. Keep the browser
// calls, cross-tab lock and local binding together. Only browser-push.js talks to the API.
import { standaloneApp, appleTouchDevice } from '../shared/pwa.js';
export const PREFERENCE_PREFIX = 'openrelay.browser-push.';
export const OWNER_KEY = 'openrelay.browser-push-owner';
/** @typedef {{principal_id:string,endpoint:string,generation?:string}} PushBinding */
/** Web Push needs a secure page, a service worker, PushManager and notifications.
 * @param {typeof globalThis} environment @param {Navigator} nav @param {typeof Notification} permissions */
const pushAvailable = (environment, nav, permissions) =>
  Boolean(
    environment.isSecureContext && nav?.serviceWorker && environment.PushManager && permissions,
  );

export class PushDevice {
  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();
  /** @type {Map<string,string>} */
  #memory = new Map();
  #persistentStorage = true;
  /** @type {Promise<ServiceWorkerRegistration> | null} */
  #registrationPromise = null;
  /** A subscribe request can outlive the attempt that made it. @type {{ key: string, promise: Promise<PushSubscription> } | null} */
  #pendingSubscription = null;

  /** @param {typeof globalThis} environment */
  constructor(environment) {
    this.environment = environment;
    this.nav = environment.navigator;
  }
  /** @param {string} key */
  #read(key) {
    try {
      if (this.#persistentStorage && this.environment.localStorage)
        return this.environment.localStorage.getItem(key);
    } catch {
      this.#persistentStorage = false;
    }
    return this.#memory.get(key) ?? null;
  }
  /** @param {string} key @param {string|null} value */
  #write(key, value) {
    if (value === null) this.#memory.delete(key);
    else this.#memory.set(key, value);
    try {
      if (this.#persistentStorage) {
        if (value === null) this.environment.localStorage?.removeItem(key);
        else this.environment.localStorage?.setItem(key, value);
      }
    } catch {
      this.#persistentStorage = false; /* Private browsing can keep this session's choice in memory. */
    }
  }
  /** @returns {PushBinding|null} */
  owner() {
    try {
      const raw = this.#read(OWNER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  support() {
    const { environment, nav } = this;
    const standalone = standaloneApp(environment);
    if (appleTouchDevice(nav) && !standalone)
      return 'On iPhone or iPad, add Relay to your Home Screen, then open it there to enable notifications.';
    if (!pushAvailable(environment, nav, environment.Notification))
      return 'Browser notifications are not supported here. Use a supported browser over HTTPS.';
    return null;
  }
  /** @template T @param {()=>Promise<T>} run @returns {Promise<T>} */
  enqueue(run) {
    // PushManager exposes one subscription per service worker, shared by every
    // tab. Serialize changes across pages as well as within this controller.
    const pending = this.#tail.then(() =>
      this.nav?.locks?.request ? this.nav.locks.request('openrelay-browser-push', run) : run(),
    );
    this.#tail = pending.catch(() => {});
    return pending;
  }
  /** @template T @param {Promise<T>} promise @param {string} message @returns {Promise<T>} */
  async #within(promise, message, milliseconds = 15000) {
    let timer;
    try {
      return await Promise.race([
        promise,
        /** @type {Promise<never>} */ (
          new Promise((_, reject) => {
            timer = (this.environment.setTimeout || setTimeout)(
              () => reject(new Error(message)),
              milliseconds,
            );
          })
        ),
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
  /** @param {ServiceWorkerRegistration} registration */
  subscriptionFor(registration) {
    return this.#within(
      registration.pushManager.getSubscription(),
      'Couldn’t check this browser’s notification connection. Try again.',
    );
  }
  /** @param {string} endpoint */
  clearOwner(endpoint) {
    if (this.owner()?.endpoint === endpoint) this.#write(OWNER_KEY, null);
  }
  /** @param {PushSubscription} subscription */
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
  /** @param {unknown} encoded */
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
  /** @param {ServiceWorkerRegistration} registration @param {Uint8Array<ArrayBuffer>} key @returns {Promise<PushSubscription>} */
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

  /** @param {PushSubscription} subscription @param {Uint8Array} expected */
  sameKey(subscription, expected) {
    const existing = subscription.options?.applicationServerKey;
    return !existing || new Uint8Array(existing).join() === expected.join();
  }
  /** @param {string|undefined} id */
  preference(id) {
    return this.#read(PREFERENCE_PREFIX + id) === 'on';
  }
  /** @param {string} id @param {boolean} enabled */
  setPreference(id, enabled) {
    this.#write(PREFERENCE_PREFIX + id, enabled ? 'on' : null);
  }
  /** @param {string} id @param {string} endpoint */
  boundTo(id, endpoint) {
    const current = this.owner();
    return current?.principal_id === id && current?.endpoint === endpoint;
  }
  /** @param {string} id @param {string} endpoint @param {string} [generation] */
  saveOwner(id, endpoint, generation) {
    this.#write(OWNER_KEY, JSON.stringify({ principal_id: id, endpoint, generation }));
  }
}

// @ts-check
// Browser permission is origin-wide; OpenRelay's opt-in and subscription belong to a
// specific human identity. No message bodies or credentials are stored here.
import { PushDevice, OWNER_KEY, PREFERENCE_PREFIX } from './push-device.js';

const NOTHING = () => {};
const SIGNED_OUT = 'Sign in to enable browser notifications.';
/**
 * @typedef {{id?: string}} Session
 * @typedef {{id: string}} ActiveSession
 * @typedef {'on'|'off'|'blocked'|'enabling'|'error'} PushState
 * @typedef {{state: PushState|'unsupported', message: string}} PushStatus
 */
/** @param {Session} token @returns {token is ActiveSession} */
const signedIn = (token) => !!token.id;
/** The usual text for each state. */
const MESSAGES = {
  off: 'Browser notifications are off.',
  blocked: 'Notifications are blocked. Allow them in your browser’s site settings.',
  on: 'Browser notifications are on for messages sent to you.',
};
const SETUP_ERRORS = new Map([
  [
    'NotAllowedError',
    'Your browser didn’t allow notifications. Check this site’s notification permission and try again.',
  ],
  [
    'AbortError',
    'Couldn’t connect to your browser’s notification service. Check your connection and try again.',
  ],
]);

/** @param {ActiveSession} token */
const keyPath = (token) => '/push/key?expected_principal_id=' + encodeURIComponent(token.id);
/** @param {Error} error */
const setupError = (error) =>
  SETUP_ERRORS.get(error.name) ??
  (error.message || 'Couldn’t enable browser notifications. Try again.');

export class BrowserPush {
  // The session object is also the cancellation token. Replace it on every
  // identity change or disable, even if the next account has the same id.
  /** @type {Session} */ session = {};
  /** @type {Promise<boolean> | null} */ operation = null;
  /** @type {'enable' | 'disable'} */ retryAction = 'enable';
  /** @type {PushStatus} */ current = { state: 'off', message: SIGNED_OUT };

  /**
   * @param {{ api: import('../shared/api-client.js').Api, onChange?: (status: PushStatus) => void,
   *   onPush?: (data: {type:"mailbox_changed", principal_id?:string}) => void, onUnauthorized?: (error: Error) => void, environment?: typeof globalThis }} options
   */
  constructor({
    api,
    onChange = NOTHING,
    onPush = NOTHING,
    onUnauthorized = NOTHING,
    environment = globalThis,
  }) {
    this.api = api;
    this.onChange = onChange;
    this.onPush = onPush;
    this.onUnauthorized = onUnauthorized;
    this.environment = environment;
    this.device = new PushDevice(environment);
    this.permissions = environment.Notification;
    this.lastPermission = this.permissions?.permission;
    this.listen();
  }
  /** @param {PushState} state @param {string} [message] */
  publish(state, message = state === 'error' || state === 'enabling' ? '' : MESSAGES[state]) {
    this.current = { state, message };
    this.onChange(this.status());
  }
  /** A shown “on” or “blocked” lapses with the permission, preference or binding behind it. @param {string} permission */
  lapsed(permission) {
    if (this.current.state === 'on')
      return (
        permission !== 'granted' ||
        !this.device.preference(this.session.id) ||
        this.device.owner()?.principal_id !== this.session.id
      );
    return this.current.state === 'blocked' && permission !== 'denied';
  }
  /** @returns {PushStatus} */
  status() {
    const unsupported = this.device.support();
    if (unsupported) return { state: 'unsupported', message: unsupported };
    const permission = this.permissions.permission;
    if (this.session.id && permission === 'denied')
      return { state: 'blocked', message: MESSAGES.blocked };
    return this.lapsed(permission) ? { state: 'off', message: MESSAGES.off } : { ...this.current };
  }
  /** @param {import('../shared/api-client.js').ApiError} error @param {Session} token */
  unauthorized(error, token) {
    if (
      token !== this.session ||
      !(error.status === 401 || (error.status === 409 && error.code === 'identity_changed'))
    )
      return;
    this.onUnauthorized(
      Object.assign(
        new Error(
          error.status === 409 ? 'Your sign-in changed. Reload Relay to continue.' : error.message,
        ),
        { status: 401 },
      ),
    );
  }
  /** Another identity's saved binding that this controller may retire, or null.
   * @param {Session} token @param {string|undefined} previousId
   */
  otherBinding(token, previousId) {
    const previous = this.device.owner();
    if (!previous || previous.principal_id === token.id || this.device.support()) return null;
    // A stale tab can be signed out after another tab has already switched
    // accounts. Sign-out may retire only the identity this controller held.
    if (!token.id && (!previousId || previous.principal_id !== previousId)) return null;
    return previous;
  }
  /** @param {Session} token @param {string|undefined} previousId */
  async retireOtherIdentity(token, previousId) {
    if (token !== this.session) return;
    const previous = this.otherBinding(token, previousId);
    if (!previous) return;
    const registration = await this.device.ready();
    if (token !== this.session) return;
    const subscription = await this.device.subscriptionFor(registration);
    if (token !== this.session || !this.device.boundTo(previous.principal_id, previous.endpoint))
      return;
    if (subscription?.endpoint === previous.endpoint) await this.device.unsubscribe(subscription);
    else this.device.clearOwner(previous.endpoint);
  }

  // Keep an existing subscription only when both its owner and application key match.
  /** @param {ActiveSession} token @param {ServiceWorkerRegistration} registration @param {Uint8Array} key */
  async existing(token, registration, key) {
    const subscription = await this.device.subscriptionFor(registration);
    if (!subscription || token !== this.session) return null;
    if (
      this.device.sameKey(subscription, key) &&
      this.device.boundTo(token.id, subscription.endpoint)
    )
      return subscription;
    await this.device.unsubscribe(subscription);
    return null;
  }
  /** Saves the binding in this browser and on the server, then reports on.
   * @param {ActiveSession} token @param {PushSubscription} subscription
   */
  async bind(token, subscription) {
    this.device.saveOwner(token.id, subscription.endpoint);
    this.publish('enabling', 'Saving notification settings…');
    const result = await this.api('/push/subscriptions', {
      method: 'POST',
      data: { ...subscription.toJSON(), expected_principal_id: token.id },
    });
    if (token !== this.session) {
      await this.device.unsubscribe(subscription);
      return false;
    }
    if (result?.generation)
      this.device.saveOwner(token.id, subscription.endpoint, result.generation);
    this.publish('on');
    return true;
  }

  // Only roll back a subscription created here. Existing bindings can be retried.
  /** @param {ActiveSession} token @param {PushSubscription} subscription */
  async discardCreated(token, subscription) {
    await this.device.unsubscribe(subscription).catch(NOTHING);
    if (token === this.session) await this.removeBinding(token, subscription);
  }

  /** @param {ActiveSession} token */
  async configure(token) {
    let created;
    try {
      this.publish('enabling', 'Starting browser notifications…');
      const registration = await this.device.ready();
      if (token !== this.session) return false;
      // Check the cookie identity before touching an existing subscription.
      const configuration = await this.api(keyPath(token));
      if (token !== this.session) return false;
      const key = this.device.applicationKey(configuration.public_key);
      const subscription = await this.existing(token, registration, key);
      if (token !== this.session) return false;
      if (subscription) return await this.bind(token, subscription);
      this.publish('enabling', 'Connecting to your browser…');
      created = await this.device.subscribe(registration, key);
      if (token === this.session) return await this.bind(token, created);
      await this.device.unsubscribe(created);
    } catch (error) {
      if (created) await this.discardCreated(token, created);
      this.unauthorized(error, token);
      if (token === this.session)
        this.publish(
          this.permissions.permission === 'denied' ? 'blocked' : 'error',
          setupError(error),
        );
    }
    return false;
  }
  /** @param {()=>Promise<boolean>} work */
  run(work) {
    const promise = this.device.enqueue(work);
    this.operation = promise;
    void promise
      .finally(() => {
        if (this.operation === promise) this.operation = null;
      })
      .catch(NOTHING);
    return promise;
  }
  /** Another identity holds the browser binding, and this one is not about to take it over.
   * @param {ActiveSession} token
   */
  yieldsToOther(token) {
    if (this.device.preference(token.id) && this.permissions.permission === 'granted') return false;
    const principal = this.device.owner()?.principal_id;
    return Boolean(principal) && principal !== token.id;
  }
  /**
   * Retires another identity's binding that this one won't replace, once the server confirms
   * who is signed in. False when nothing more should happen.
   * @param {Session} token @param {string|undefined} previousId
   */
  async retireStaleBinding(token, previousId) {
    try {
      if (!signedIn(token)) {
        await this.retireOtherIdentity(token, previousId);
        return false;
      }
      if (this.yieldsToOther(token)) {
        await this.api(keyPath(token));
        if (token !== this.session) return false;
        await this.retireOtherIdentity(token, previousId);
      }
      return true;
    } catch (error) {
      this.unauthorized(error, token);
      if (token === this.session) this.publish('error', error.message);
      return false;
    }
  }
  /** Restores an opted-in identity's subscription, or finishes turning off one that failed to.
   * @param {ActiveSession} token
   */
  async restore(token) {
    if (!this.device.preference(token.id)) {
      // A failed local unsubscribe must not become a false “off” on reload.
      if (this.device.owner()?.principal_id !== token.id) return false;
      this.publish('enabling', 'Turning browser notifications off…');
      return this.turnOff(token);
    }
    if (this.permissions.permission !== 'granted') return false;
    this.publish('enabling', 'Restoring browser notifications…');
    return this.configure(token);
  }

  /** @param {{id?:string,kind?:string}|null} principal */
  setIdentity(principal) {
    const previousId = this.session.id;
    /** @type {Session} */
    const token = principal && principal.kind !== 'agent' ? { id: principal.id } : {};
    this.session = token;
    this.operation = null;
    this.retryAction = token.id && this.device.preference(token.id) ? 'enable' : 'disable';
    this.publish('off', token.id ? MESSAGES.off : SIGNED_OUT);
    if (this.device.support()) return Promise.resolve(false);
    return this.run(async () => {
      if (token !== this.session || !(await this.retireStaleBinding(token, previousId)))
        return false;
      if (token !== this.session || !signedIn(token)) return false;
      return this.restore(token);
    });
  }
  enable() {
    if (!signedIn(this.session) || this.device.support()) {
      this.onChange(this.status());
      return Promise.resolve(false);
    }
    this.retryAction = 'enable';
    if (this.status().state === 'on') return Promise.resolve(true);

    if (this.operation && this.current.state === 'enabling') return this.operation;
    const token = this.session;
    // Call directly in the click handler, before any await, for Safari/iOS.
    let permission;
    this.publish('enabling', 'Enabling browser notifications…');
    try {
      permission = Promise.resolve(
        this.permissions.permission === 'default'
          ? this.permissions.requestPermission()
          : this.permissions.permission,
      ).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    } catch (error) {
      this.publish('error', error.message || 'Couldn’t request notification permission.');
      return Promise.resolve(false);
    }
    return this.run(async () => {
      try {
        const answer = await permission;
        if (token !== this.session) return false;
        if ('error' in answer) throw answer.error;
        const result = answer.value;
        if (result !== 'granted') {
          this.device.setPreference(token.id, false);
          this.publish(result === 'denied' ? 'blocked' : 'off');
          return false;
        }
        this.device.setPreference(token.id, true);
        return this.configure(token);
      } catch (error) {
        if (token === this.session)
          this.publish(
            'error',
            error.message || 'Couldn’t enable browser notifications. Try again.',
          );
        return false;
      }
    });
  }

  /**
   * @param {Session} token
   * @param {{endpoint:string}} subscription
   * @param {{reportFailure?:boolean,bound?:{endpoint:string,generation?:string}|null}} [options]
   */
  async removeBinding(token, { endpoint }, { reportFailure = false, bound } = {}) {
    const expected = bound?.endpoint === endpoint ? bound.generation : undefined;
    try {
      await this.api('/push/subscriptions', {
        method: 'DELETE',
        ...(expected ? { expected } : {}),
        data: { endpoint, expected_principal_id: token.id },
      });
    } catch (error) {
      if (reportFailure) this.unauthorized(error, token);
    }
  }
  /** A removed subscription is off even if a later step failed.
   * @param {Session} token @param {boolean} removed @param {Error} error
   */
  reportTurnOffFailure(token, removed, error) {
    if (token !== this.session) return;
    if (removed) this.publish('off');
    else
      this.publish('error', error.message || 'Couldn’t turn off browser notifications. Try again.');
  }
  /** @param {Session} token */
  async currentSubscription(token) {
    const registration = await this.device.ready();
    if (token !== this.session) return null;
    return this.device.subscriptionFor(registration);
  }
  /** @param {Session} token */
  async turnOff(token) {
    let removed = false;
    try {
      const subscription = await this.currentSubscription(token);
      if (token !== this.session) return false;
      // Another tab may now belong to another identity. Turning this account
      // off must not remove that account's browser subscription.
      const bound = this.device.owner();
      if (bound && bound.principal_id !== token.id) {
        this.publish('off');
        return true;
      }
      if (subscription) {
        // Stop delivery locally first. An unreachable server must not leave an
        // apparently disabled browser receiving notifications.
        await this.device.unsubscribe(subscription);
        removed = true;
        if (token !== this.session) return false;
        await this.removeBinding(token, subscription, {
          reportFailure: true,
          bound,
        });
      } else if (bound) this.device.clearOwner(bound.endpoint);
      if (token === this.session) this.publish('off');
      return true;
    } catch (error) {
      this.reportTurnOffFailure(token, removed, error);
      return removed;
    }
  }

  disable() {
    if (!this.session.id) return Promise.resolve(false);
    this.retryAction = 'disable';
    this.device.setPreference(this.session.id, false);
    const token = { id: this.session.id };
    this.session = token;
    this.publish('enabling', 'Turning browser notifications off…');
    return this.run(() => this.turnOff(token));
  }
  retry() {
    return this.retryAction === 'disable' ? this.disable() : this.enable();
  }
  permissionChanged() {
    if (this.lastPermission === this.permissions?.permission) return;
    this.lastPermission = this.permissions?.permission;
    // A permission prompt can resolve while Enable is still running. Let that
    // same attempt finish; outside it, re-check the actual subscription before
    // reporting that restored permission means notifications are on again.
    if (this.session.id && this.current.state !== 'enabling') void this.setIdentity(this.session);
    else this.onChange(this.status());
  }
  /** Follows this identity's service-worker signals, other tabs' choices and permission changes. */
  listen() {
    const nav = this.environment.navigator;
    const changed = () => this.permissionChanged();
    nav?.serviceWorker?.addEventListener('message', (event) => {
      const data = event.data;
      if (
        !this.session.id ||
        data?.type !== 'mailbox_changed' ||
        (data.principal_id && data.principal_id !== this.session.id)
      )
        return;
      if (event.origin && event.origin !== this.environment.location?.origin) return;
      this.onPush(data);
    });
    this.environment.addEventListener?.('storage', (event) => {
      if (!this.session.id) return;
      if (event.key === PREFERENCE_PREFIX + this.session.id) {
        if (event.newValue === 'on') void this.setIdentity(this.session);
        else void this.disable();
      } else if (event.key === OWNER_KEY) this.onChange(this.status());
    });
    void Promise.resolve()
      .then(() => nav?.permissions?.query({ name: 'notifications' }))
      .then((result) => result?.addEventListener('change', changed))
      .catch(NOTHING);
    this.environment.addEventListener?.('focus', changed);
    this.environment.document?.addEventListener('visibilitychange', () => {
      if (!this.environment.document.hidden) this.permissionChanged();
    });
  }
}

// @ts-check
// Browser permission is origin-wide; OpenRelay's opt-in and subscription belong to a
// specific human identity. No message bodies or credentials are stored here.
import { PushDevice, OWNER_KEY, PREFERENCE_PREFIX } from './push-device.js';

const NOTHING = () => {};
const SIGNED_OUT = 'Sign in to enable browser notifications.';
/** The usual text for each state. */
const MESSAGES = {
  off: 'Browser notifications are off.',
  blocked: 'Notifications are blocked. Allow them in your browser’s site settings.',
  on: 'Browser notifications are on for messages sent to you.',
};
/**
 * One Enable attempt: the browser registration and server key it uses, and the subscription it
 * holds, which it created itself or found.
 * @typedef {{ registration: any, key: Uint8Array | null, subscription: any, created: boolean }} SetupAttempt
 */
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
/**
 * @param {{ api: import('./api-client.js').Api, onChange?: (status: { state: string, message: string }) => void,
 *   onPush?: (data: any) => void, onUnauthorized?: (error: Error) => void, environment?: any }} options
 */
export function createBrowserPush({
  api,
  onChange = NOTHING,
  onPush = NOTHING,
  onUnauthorized = NOTHING,
  environment = globalThis,
}) {
  const device = new PushDevice(environment);
  const nav = environment.navigator,
    permissions = environment.Notification;
  /** @type {{ id: string } | null} */ let identity = null;
  /** @type {{ token: { generation: number, id?: string }, promise: Promise<boolean> } | null} */ let operation =
    null;
  /** @type {'enable' | 'disable'} */ let retryAction = 'enable';
  let generation = 0;
  let lastPermission = permissions?.permission;
  let current = { state: 'off', message: SIGNED_OUT };
  function publish(state, message = MESSAGES[state]) {
    current = { state, message };
    onChange(status());
  }
  /** A shown “on” or “blocked” lapses with the permission, preference or binding behind it. @param {string} permission */
  function lapsed(permission) {
    if (current.state === 'on')
      return (
        permission !== 'granted' ||
        !device.preference(identity?.id) ||
        device.owner()?.principal_id !== identity?.id
      );
    return current.state === 'blocked' && permission !== 'denied';
  }
  function status() {
    const unsupported = device.support();
    if (unsupported) return { state: 'unsupported', message: unsupported };
    const permission = permissions.permission;
    if (identity && permission === 'denied') return { state: 'blocked', message: MESSAGES.blocked };
    return lapsed(permission) ? { state: 'off', message: MESSAGES.off } : { ...current };
  }
  const valid = (token) => token.generation === generation && token.id === identity?.id;
  const capture = () => ({ generation, id: identity?.id });
  const keyPath = (token) => '/push/key?expected_principal_id=' + encodeURIComponent(token.id);
  function unauthorized(error, token) {
    if (
      !valid(token) ||
      !(error.status === 401 || (error.status === 409 && error.code === 'identity_changed'))
    )
      return;
    onUnauthorized(
      Object.assign(
        new Error(
          error.status === 409 ? 'Your sign-in changed. Reload Relay to continue.' : error.message,
        ),
        { status: 401 },
      ),
    );
  }
  /** Another identity's saved binding that this controller may retire, or null. */
  function otherBinding(token, previousId) {
    const previous = device.owner();
    if (!previous || previous.principal_id === token.id || device.support()) return null;
    // A stale tab can be signed out after another tab has already switched
    // accounts. Sign-out may retire only the identity this controller held.
    if (!token.id && (!previousId || previous.principal_id !== previousId)) return null;
    return previous;
  }
  async function retireOtherIdentity(token, previousId) {
    if (!valid(token)) return;
    const previous = otherBinding(token, previousId);
    if (!previous) return;
    const registration = await device.ready();
    if (!valid(token)) return;
    const subscription = await device.subscriptionFor(registration);
    if (!valid(token) || !device.boundTo(previous.principal_id, previous.endpoint)) return;
    if (subscription?.endpoint === previous.endpoint) await device.unsubscribe(subscription);
    else device.clearOwner(previous.endpoint);
  }
  const setupError = (error) =>
    SETUP_ERRORS.get(error.name) ??
    (error.message || 'Couldn’t enable browser notifications. Try again.');
  /** The subscription already belongs to this identity, with this application key. */
  const boundHere = (subscription, key, token) =>
    device.sameKey(subscription, key) && device.boundTo(token.id, subscription.endpoint);
  /**
   * Keeps this identity's subscription or replaces it with a new one, recording it in attempt.
   * False once the attempt is no longer current.
   * @param {SetupAttempt} attempt
   */
  async function obtainSubscription(token, attempt) {
    const { registration, key } = attempt;
    attempt.subscription = await device.subscriptionFor(registration);
    if (!valid(token)) return false;
    if (attempt.subscription && !boundHere(attempt.subscription, key, token)) {
      await device.unsubscribe(attempt.subscription);
      attempt.subscription = null;
      if (!valid(token)) return false;
    }
    if (attempt.subscription) return true;
    publish('enabling', 'Connecting to your browser…');
    attempt.subscription = await device.subscribe(registration, key);
    attempt.created = true;
    if (valid(token)) return true;
    await device.unsubscribe(attempt.subscription);
    return false;
  }
  /** Saves the binding in this browser and on the server, then reports on. */
  async function bind(token, subscription) {
    device.saveOwner(token.id, subscription.endpoint);
    publish('enabling', 'Saving notification settings…');
    await api('/push/subscriptions', {
      method: 'POST',
      data: { ...subscription.toJSON(), expected_principal_id: token.id },
    });
    if (!valid(token)) {
      await device.unsubscribe(subscription);
      return false;
    }
    publish('on');
    return true;
  }
  /**
   * A subscription created by an unsuccessful attempt must not become a hidden opt-in.
   * Existing subscriptions stay available for a safe retry.
   * @param {SetupAttempt} attempt
   */
  async function discardCreated(token, attempt) {
    const { subscription, created } = attempt;
    if (!created || !subscription) return;
    try {
      await device.unsubscribe(subscription);
    } catch {
      /* Keep the setup error visible; a later retry can reconcile it. */
    }
    if (valid(token)) await removeBinding(token, subscription);
  }
  function reportSetupFailure(token, error) {
    if (!valid(token)) return;
    unauthorized(error, token);
    if (!valid(token)) return;
    publish(permissions.permission === 'denied' ? 'blocked' : 'error', setupError(error));
  }
  async function configure(token) {
    /** @type {SetupAttempt} */
    const attempt = { registration: null, key: null, subscription: null, created: false };
    try {
      publish('enabling', 'Starting browser notifications…');
      attempt.registration = await device.ready();
      if (!valid(token)) return false;
      // Validate the cookie identity before touching the browser subscription,
      // not only when the final server binding is written.
      const configuration = await api(keyPath(token));
      if (!valid(token)) return false;
      attempt.key = device.applicationKey(configuration.public_key);
      if (!(await obtainSubscription(token, attempt))) return false;
      return await bind(token, attempt.subscription);
    } catch (error) {
      await discardCreated(token, attempt);
      reportSetupFailure(token, error);
      return false;
    }
  }
  function run(token, work) {
    const promise = device.enqueue(work);
    operation = { token, promise };
    void promise
      .finally(() => {
        if (operation?.promise === promise) operation = null;
      })
      .catch(NOTHING);
    return promise;
  }
  /** Another identity holds the browser binding, and this one is not about to take it over. */
  function yieldsToOther(token) {
    if (device.preference(token.id) && permissions.permission === 'granted') return false;
    const principal = device.owner()?.principal_id;
    return Boolean(principal) && principal !== token.id;
  }
  /**
   * Retires another identity's binding that this one won't replace, once the server confirms
   * who is signed in. False when nothing more should happen.
   */
  async function retireStaleBinding(token, previousId) {
    try {
      if (!identity) {
        await retireOtherIdentity(token, previousId);
        return false;
      }
      if (yieldsToOther(token)) {
        await api(keyPath(token));
        if (!valid(token)) return false;
        await retireOtherIdentity(token, previousId);
      }
      return true;
    } catch (error) {
      unauthorized(error, token);
      if (valid(token)) publish('error', error.message);
      return false;
    }
  }
  /** Restores an opted-in identity's subscription, or finishes turning off one that failed to. */
  async function restore(token) {
    if (!device.preference(token.id)) {
      // A failed local unsubscribe must not become a false “off” on reload.
      if (device.owner()?.principal_id !== token.id) return false;
      publish('enabling', 'Turning browser notifications off…');
      return turnOff(token);
    }
    if (permissions.permission !== 'granted') return false;
    publish('enabling', 'Restoring browser notifications…');
    return configure(token);
  }
  function setIdentity(principal) {
    const previousId = identity?.id;
    generation++;
    identity = principal && principal.kind !== 'agent' ? { id: principal.id } : null;
    const token = capture();
    operation = null;
    retryAction = identity && device.preference(identity.id) ? 'enable' : 'disable';
    publish('off', identity ? MESSAGES.off : SIGNED_OUT);
    if (device.support()) return Promise.resolve(false);
    return run(token, async () => {
      if (!valid(token) || !(await retireStaleBinding(token, previousId))) return false;
      if (!valid(token)) return false;
      return restore(token);
    });
  }
  function enable() {
    if (!identity || device.support()) {
      onChange(status());
      return Promise.resolve(false);
    }
    retryAction = 'enable';
    if (status().state === 'on') return Promise.resolve(true);
    if (operation && valid(operation.token) && current.state === 'enabling')
      return operation.promise;
    const token = capture();
    // Call directly in the click handler, before any await, for Safari/iOS.
    let permission;
    publish('enabling', 'Enabling browser notifications…');
    try {
      permission = Promise.resolve(
        permissions.permission === 'default'
          ? permissions.requestPermission()
          : permissions.permission,
      ).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    } catch (error) {
      publish('error', error.message || 'Couldn’t request notification permission.');
      return Promise.resolve(false);
    }
    return run(token, async () => {
      try {
        const answer = await permission;
        if (!valid(token)) return false;
        if (answer.error) throw answer.error;
        const result = answer.value;
        if (result !== 'granted') {
          device.setPreference(token.id, false);
          publish(result === 'denied' ? 'blocked' : 'off');
          return false;
        }
        device.setPreference(token.id, true);
        return configure(token);
      } catch (error) {
        if (valid(token))
          publish('error', error.message || 'Couldn’t enable browser notifications. Try again.');
        return false;
      }
    });
  }
  /** A failed enable keeps its original error. On explicit disable also surface lost access.
   * @param {(error: any, token: any) => void} [onFailure] */
  async function removeBinding(token, { endpoint }, onFailure = NOTHING) {
    try {
      await api('/push/subscriptions', {
        method: 'DELETE',
        data: { endpoint, expected_principal_id: token.id },
      });
    } catch (error) {
      onFailure(error, token);
    }
  }
  /** A removed subscription is off even if a later step failed. */
  function reportTurnOffFailure(token, removed, error) {
    if (!valid(token)) return;
    if (removed) publish('off');
    else publish('error', error.message || 'Couldn’t turn off browser notifications. Try again.');
  }
  async function turnOff(token) {
    let removed = false;
    try {
      const registration = await device.ready();
      if (!valid(token)) return false;
      const subscription = await device.subscriptionFor(registration);
      if (!valid(token)) return false;
      // Another tab may now belong to another identity. Turning this account
      // off must not remove that account's browser subscription.
      const bound = device.owner();
      if (bound && bound.principal_id !== token.id) {
        publish('off');
        return true;
      }
      if (subscription) {
        // Stop delivery locally first. An unreachable server must not leave an
        // apparently disabled browser receiving notifications.
        await device.unsubscribe(subscription);
        removed = true;
        if (!valid(token)) return false;
        await removeBinding(token, subscription, unauthorized);
      } else if (bound) device.clearOwner(bound.endpoint);
      if (valid(token)) publish('off');
      return true;
    } catch (error) {
      reportTurnOffFailure(token, removed, error);
      return removed;
    }
  }
  function disable() {
    if (!identity) return Promise.resolve(false);
    retryAction = 'disable';
    device.setPreference(identity.id, false);
    generation++;
    const token = capture();
    publish('enabling', 'Turning browser notifications off…');
    return run(token, () => turnOff(token));
  }
  function permissionChanged() {
    if (lastPermission === permissions?.permission) return;
    lastPermission = permissions?.permission;
    // A permission prompt can resolve while Enable is still running. Let that
    // same attempt finish; outside it, re-check the actual subscription before
    // reporting that restored permission means notifications are on again.
    if (identity && current.state !== 'enabling') void setIdentity(identity);
    else onChange(status());
  }
  /** Follows this identity's service-worker signals, other tabs' choices and permission changes. */
  function listen() {
    nav?.serviceWorker?.addEventListener('message', (event) => {
      const data = event.data;
      if (
        !identity ||
        data?.type !== 'mailbox_changed' ||
        (data.principal_id && data.principal_id !== identity.id)
      )
        return;
      if (event.origin && event.origin !== environment.location?.origin) return;
      onPush(data);
    });
    environment.addEventListener?.('storage', (event) => {
      if (!identity) return;
      if (event.key === PREFERENCE_PREFIX + identity.id) {
        if (event.newValue === 'on') void setIdentity(identity);
        else void disable();
      } else if (event.key === OWNER_KEY) onChange(status());
    });
    void Promise.resolve()
      .then(() => nav?.permissions?.query({ name: 'notifications' }))
      .then((result) => result?.addEventListener('change', permissionChanged))
      .catch(NOTHING);
    environment.addEventListener?.('focus', permissionChanged);
    environment.document?.addEventListener('visibilitychange', () => {
      if (!environment.document.hidden) permissionChanged();
    });
  }
  listen();
  return {
    setIdentity,
    status,
    enable,
    disable,
    retry: () => ({ enable, disable })[retryAction](),
    reset: () => setIdentity(null),
  };
}

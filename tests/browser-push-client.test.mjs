import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserPush } from '../public/browser-push.js';

const person = { id: 'own_fixture', kind: 'owner' },
  other = { id: 'human_other', kind: 'human' };
const preference = (id) => 'openrelay.browser-push.' + id;
const key = Buffer.from([4, ...Array(64).fill(7)]).toString('base64url');
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 30 && !check(); i++) await settle();
  assert.ok(check(), 'Expected operation was reached');
}
function fixture({ permission = 'granted', stored = [], api } = {}) {
  const storage = new Map(stored),
    events = new Map(),
    workerEvents = new Map(),
    calls = [],
    states = [],
    pushed = [],
    unauthorized = [];
  const controls = { subscribe: null, request: null, unsubscribe: null },
    counts = { permission: 0, register: 0, subscribe: 0, unsubscribe: 0 };
  let current = null,
    serial = 0;
  const environment = {
    isSecureContext: true,
    PushManager: function () {},
    location: { origin: 'https://openrelay.test' },
    atob,
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, listener) => events.set(type, listener),
    localStorage: {
      getItem: (name) => storage.get(name) ?? null,
      setItem: (name, value) => storage.set(name, value),
      removeItem: (name) => storage.delete(name),
    },
    Notification: {
      permission,
      requestPermission() {
        counts.permission++;
        return Promise.resolve(controls.request?.() ?? 'granted').then((value) => {
          this.permission = value;
          return value;
        });
      },
    },
    navigator: {
      userAgent: 'Test Browser',
      serviceWorker: {
        addEventListener: (type, listener) => workerEvents.set(type, listener),
        async register() {
          counts.register++;
          return registration;
        },
      },
    },
  };
  function subscription() {
    const item = {
      endpoint: 'https://fcm.googleapis.com/fixture/' + ++serial,
      options: { applicationServerKey: Buffer.from(key, 'base64url') },
      toJSON: () => ({ endpoint: item.endpoint, keys: { p256dh: 'fixture', auth: 'fixture' } }),
      async unsubscribe() {
        counts.unsubscribe++;
        const result = await controls.unsubscribe?.(item);
        if (result === false) return false;
        if (current === item) current = null;
        return true;
      },
    };
    current = item;
    return item;
  }
  const registration = {
    active: {},
    pushManager: {
      async getSubscription() {
        return current;
      },
      async subscribe(options) {
        assert.equal(options.userVisibleOnly, true);
        counts.subscribe++;
        return controls.subscribe ? controls.subscribe() : subscription();
      },
    },
  };
  environment.navigator.serviceWorker.ready = Promise.resolve(registration);
  function make() {
    return createBrowserPush({
      environment,
      onChange: (state) => states.push(state),
      onPush: (data) => pushed.push(data),
      onUnauthorized: (error) => unauthorized.push(error),
      api: async (path, options = {}) => {
        calls.push({ path, options });
        const endpoint = path.split('?')[0];
        return api
          ? api(endpoint, options)
          : endpoint === '/push/key'
            ? { public_key: key }
            : { ok: true };
      },
    });
  }
  const client = make();
  return {
    client,
    make,
    environment,
    controls,
    counts,
    calls,
    states,
    storage,
    events,
    workerEvents,
    pushed,
    unauthorized,
    subscription,
    registration,
    current: () => current,
  };
}

test('enable requests permission immediately in the user action and waits for server binding before reporting on', async () => {
  const permission = Promise.withResolvers(),
    bound = Promise.withResolvers();
  const f = fixture({
    permission: 'default',
    api: async (path, options) =>
      path === '/push/key'
        ? { public_key: key }
        : options.method === 'POST'
          ? bound.promise
          : { ok: true },
  });
  f.controls.request = () => permission.promise;
  await f.client.setIdentity(person);
  assert.equal(f.counts.permission, 0);
  const enabling = f.client.enable();
  assert.equal(f.counts.permission, 1);
  assert.equal(f.client.status().state, 'enabling');
  permission.resolve('granted');
  await until(() => f.calls.some((call) => call.options.method === 'POST'));
  assert.equal(f.client.status().state, 'enabling');
  bound.resolve({ ok: true });
  assert.equal(await enabling, true);
  assert.equal(f.client.status().state, 'on');
  assert.equal(
    f.calls.find((call) => call.options.method === 'POST').options.data.expected_principal_id,
    person.id,
  );
});

test('permission alone is not opt-in; saved identity preference restores without prompting', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.counts.subscribe, 0);
  f.storage.set(preference(person.id), 'on');
  await f.client.setIdentity(person);
  assert.equal(f.client.status().state, 'on');
  assert.equal(f.counts.permission, 0);
  assert.equal(f.counts.subscribe, 1);
});

test('denied and dismissed prompts stay off without subscribing; unsupported iOS explains Home Screen setup', async () => {
  for (const answer of ['denied', 'default']) {
    const f = fixture({ permission: 'default' });
    f.controls.request = () => answer;
    await f.client.setIdentity(person);
    assert.equal(await f.client.enable(), false);
    assert.equal(f.client.status().state, answer === 'denied' ? 'blocked' : 'off');
    assert.equal(f.counts.subscribe, 0);
    assert.equal(f.storage.get(preference(person.id)), undefined);
  }
  const f = fixture();
  f.environment.navigator.userAgent = 'iPhone';
  await f.client.setIdentity(person);
  assert.equal(f.client.status().state, 'unsupported');
  assert.match(f.client.status().message, /Home Screen/);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.counts.permission, 0);
});

test('disable stops the local subscription even if server cleanup fails, and stays off after reload', async () => {
  const f = fixture({
    api: async (path, options) => {
      if (options.method === 'DELETE') throw new Error('Offline');
      return path === '/push/key' ? { public_key: key } : { ok: true };
    },
  });
  await f.client.setIdentity(person);
  await f.client.enable();
  assert.equal(await f.client.disable(), true);
  assert.equal(f.current(), null);
  assert.equal(f.client.status().state, 'off');
  const next = f.make();
  await next.setIdentity(person);
  assert.equal(next.status().state, 'off');
  assert.equal(f.counts.subscribe, 1);
  assert.equal(f.counts.permission, 0);
});

test('a permission result after logout cannot create a subscription or persist an opt-in', async () => {
  const permission = Promise.withResolvers(),
    f = fixture({ permission: 'default' });
  f.controls.request = () => permission.promise;
  await f.client.setIdentity(person);
  const pending = f.client.enable(),
    reset = f.client.reset();
  permission.resolve('granted');
  assert.equal(await pending, false);
  await reset;
  assert.equal(f.counts.subscribe, 0);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.storage.get(preference(person.id)), undefined);
});

test('a subscription resolving after an identity switch is retired before the next identity can enable', async () => {
  const subscribing = Promise.withResolvers(),
    f = fixture();
  await f.client.setIdentity(person);
  f.controls.subscribe = () => subscribing.promise;
  const first = f.client.enable();
  await until(() => f.counts.subscribe === 1);
  const next = f.client.setIdentity(other);
  const old = f.subscription();
  f.controls.subscribe = null;
  subscribing.resolve(old);
  assert.equal(await first, false);
  await next;
  assert.equal(f.current(), null);
  assert.equal(f.counts.unsubscribe, 1);
  assert.equal(f.calls.filter((call) => call.options.method === 'POST').length, 0);
  await f.client.enable();
  assert.equal(f.client.status().state, 'on');
  assert.equal(
    f.calls.find((call) => call.options.method === 'POST').options.data.expected_principal_id,
    other.id,
  );
});

test('an old successful binding cannot turn a new identity on and its subscription is removed', async () => {
  const bound = Promise.withResolvers(),
    f = fixture({
      api: async (path, options) =>
        path === '/push/key'
          ? { public_key: key }
          : options.method === 'POST'
            ? bound.promise
            : { ok: true },
    });
  await f.client.setIdentity(person);
  const first = f.client.enable();
  await until(() => f.calls.some((call) => call.options.method === 'POST'));
  const next = f.client.setIdentity(other);
  bound.resolve({ ok: true });
  await first;
  await next;
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), null);
  assert.equal(f.counts.unsubscribe, 1);
});

test('failed setup cleans newly created subscriptions and can be retried', async () => {
  let fail = true;
  const f = fixture({
    api: async (path, options) => {
      if (options.method === 'POST' && fail) throw new Error('Unavailable');
      return path === '/push/key' ? { public_key: key } : { ok: true };
    },
  });
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.client.status().state, 'error');
  assert.equal(f.current(), null);
  assert.ok(f.calls.some((call) => call.options.method === 'DELETE'));
  fail = false;
  assert.equal(await f.client.enable(), true);
  assert.equal(f.counts.subscribe, 2);
  assert.equal(f.client.status().state, 'on');
});

test('disable fences an in-flight enable and cannot be undone by its late response', async () => {
  const bound = Promise.withResolvers(),
    f = fixture({
      api: async (path, options) =>
        path === '/push/key'
          ? { public_key: key }
          : options.method === 'POST'
            ? bound.promise
            : { ok: true },
    });
  await f.client.setIdentity(person);
  const first = f.client.enable();
  await until(() => f.calls.some((call) => call.options.method === 'POST'));
  const stopping = f.client.disable();
  bound.resolve({ ok: true });
  await first;
  await stopping;
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), null);
  assert.equal(f.storage.get(preference(person.id)), undefined);
});

test('only matching or legacy service-worker signals refresh this identity; logout clears it', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  const message = f.workerEvents.get('message');
  message({
    origin: 'https://foreign.test',
    data: { type: 'mailbox_changed', principal_id: person.id },
  });
  message({ data: { type: 'mailbox_changed', principal_id: other.id } });
  message({ data: { type: 'unrelated' } });
  message({ data: { type: 'mailbox_changed', principal_id: person.id } });
  message({ data: { type: 'mailbox_changed' } });
  assert.equal(f.pushed.length, 2);
  await f.client.reset();
  message({ data: { type: 'mailbox_changed', principal_id: person.id } });
  assert.equal(f.pushed.length, 2);
});

test('a foreign or unknown browser subscription is replaced, not attached to a new identity', async () => {
  const f = fixture(),
    old = f.subscription();
  await f.client.setIdentity(person);
  await f.client.enable();
  assert.equal(f.counts.unsubscribe, 1);
  assert.notEqual(f.current().endpoint, old.endpoint);
  assert.equal(
    f.calls.find((call) => call.options.method === 'POST').options.data.endpoint,
    f.current().endpoint,
  );
});

test('identity mismatch is not reported as on and a failed unsubscribe remains an explicit error', async () => {
  const f = fixture({
    api: async (path, options) => {
      if (options.method === 'POST')
        throw Object.assign(new Error('Your account changed.'), { status: 409 });
      return path === '/push/key' ? { public_key: key } : { ok: true };
    },
  });
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.client.status().state, 'error');
  assert.equal(f.current(), null);
  const g = fixture();
  await g.client.setIdentity(person);
  await g.client.enable();
  g.controls.unsubscribe = () => false;
  assert.equal(await g.client.disable(), false);
  assert.equal(g.client.status().state, 'error');
  assert.match(g.client.status().message, /turn off/);
});

test('a subscription already removed by another tab is successfully considered off', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  f.controls.unsubscribe = async (subscription) => {
    f.controls.unsubscribe = null;
    await subscription.unsubscribe();
    return false;
  };
  assert.equal(await f.client.disable(), true);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), null);
});

test('an unsuccessful disable is retried on reload and never reported off while delivery is still active', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  f.controls.unsubscribe = () => false;
  assert.equal(await f.client.disable(), false);
  assert.ok(f.current());
  const next = f.make();
  await next.setIdentity(person);
  assert.equal(next.status().state, 'error');
  assert.ok(f.current());
  assert.equal(f.counts.subscribe, 1);
  f.controls.unsubscribe = null;
  await next.setIdentity(person);
  assert.equal(next.status().state, 'off');
  assert.equal(f.current(), null);
  assert.equal(f.storage.get(preference(person.id)), undefined);
});

test('a stale tab disabling notifications cannot remove another identity’s current subscription', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  const replacement = f.subscription();
  f.storage.set(
    'openrelay.browser-push-owner',
    JSON.stringify({ principal_id: other.id, endpoint: replacement.endpoint }),
  );
  assert.equal(await f.client.disable(), true);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), replacement);
  assert.equal(f.counts.unsubscribe, 0);
  assert.equal(f.calls.filter((call) => call.options.method === 'DELETE').length, 0);
});

test('a stale tab signing out cannot retire the subscription another identity enabled', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  const replacement = f.subscription();
  f.storage.set(
    'openrelay.browser-push-owner',
    JSON.stringify({ principal_id: other.id, endpoint: replacement.endpoint }),
  );
  await f.client.reset();
  assert.equal(f.current(), replacement);
  assert.equal(f.counts.unsubscribe, 0);
  assert.match(f.client.status().message, /Sign in/);
  const currentTab = f.make();
  f.storage.set(preference(other.id), 'on');
  await currentTab.setIdentity(other);
  await currentTab.reset();
  assert.equal(f.current(), null);
  assert.equal(
    f.counts.unsubscribe,
    1,
    'the current identity can still retire its own binding on logout',
  );
});

test('retry after an unsuccessful disable keeps the opt-in off and only retries removal', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  f.controls.unsubscribe = () => false;
  assert.equal(await f.client.disable(), false);
  assert.equal(f.client.status().state, 'error');
  f.controls.unsubscribe = null;
  assert.equal(await f.client.retry(), true);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), null);
  assert.equal(f.storage.get(preference(person.id)), undefined);
  assert.equal(f.counts.subscribe, 1);
  assert.equal(f.calls.filter((call) => call.options.method === 'POST').length, 1);
});

test('retry after an unsuccessful enable preserves the synchronous permission gesture', async () => {
  const f = fixture({ permission: 'default' });
  await f.client.setIdentity(person);
  f.controls.request = () => Promise.reject(new Error('Temporary permission error'));
  assert.equal(await f.client.enable(), false);
  assert.equal(f.client.status().state, 'error');
  f.controls.request = () => 'granted';
  const retried = f.client.retry();
  assert.equal(f.counts.permission, 2, 'requestPermission is called before retry returns');
  assert.equal(await retried, true);
  assert.equal(f.client.status().state, 'on');
  assert.equal(f.storage.get(preference(person.id)), 'on');
});

test('removed persistent preferences do not fall back to stale in-memory opt-in on another page', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  await f.client.enable();
  f.storage.delete(preference(person.id));
  await f.client.setIdentity(person);
  assert.equal(f.client.status().state, 'off');
  assert.equal(f.current(), null);
  assert.equal(f.counts.subscribe, 1);
});

test('unauthorized callbacks can reset identity without a stale operation replacing the signed-out state', async () => {
  const f = fixture({
    api: async () => {
      throw Object.assign(new Error('Session ended'), { status: 401 });
    },
  });
  const client = createBrowserPush({
    environment: f.environment,
    api: async () => {
      throw Object.assign(new Error('Session ended'), { status: 401 });
    },
    onUnauthorized: () => {
      void client.reset();
    },
  });
  await client.setIdentity(person);
  assert.equal(await client.enable(), false);
  await settle();
  assert.equal(client.status().state, 'off');
  assert.match(client.status().message, /Sign in/);
});

test('the server identity is checked before a stale tab can replace another account’s subscription', async () => {
  const f = fixture({
    api: async (path) => {
      if (path === '/push/key')
        throw Object.assign(new Error('Your account changed.'), {
          status: 409,
          code: 'identity_changed',
        });
      return { ok: true };
    },
  });
  const replacement = f.subscription();
  f.storage.set(
    'openrelay.browser-push-owner',
    JSON.stringify({ principal_id: other.id, endpoint: replacement.endpoint }),
  );
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.current(), replacement);
  assert.equal(f.counts.unsubscribe, 0);
  assert.equal(f.counts.subscribe, 0);
  assert.ok(
    f.calls.every(
      (call) =>
        new URL(call.path, 'https://openrelay.test').searchParams.get('expected_principal_id') ===
        person.id,
    ),
  );
  assert.ok(f.unauthorized.length);
  assert.ok(f.unauthorized.every((error) => error.status === 401));
});

test('two tabs serialize subscription creation with their shared browser lock', async () => {
  const f = fixture(),
    subscribed = Promise.withResolvers();
  let lock = Promise.resolve();
  f.environment.navigator.locks = {
    request(name, run) {
      assert.equal(name, 'openrelay-browser-push');
      const next = lock.then(run);
      lock = next.catch(() => {});
      return next;
    },
  };
  const second = f.make();
  await f.client.setIdentity(person);
  await second.setIdentity(person);
  f.controls.subscribe = () => subscribed.promise;
  const first = f.client.enable();
  await until(() => f.counts.subscribe === 1);
  const next = second.enable();
  await settle();
  assert.equal(f.counts.subscribe, 1);
  subscribed.resolve(f.subscription());
  assert.equal(await first, true);
  assert.equal(await next, true);
  assert.equal(f.counts.subscribe, 1);
  assert.equal(f.counts.unsubscribe, 0);
  assert.equal(f.client.status().state, 'on');
  assert.equal(second.status().state, 'on');
});

test('subscription quota and endpoint conflicts remain actionable errors without signing the user out', async () => {
  for (const [code, message] of [
    [
      'subscription_limit',
      'Too many browsers. Turn off notifications in another browser and try again.',
    ],
    ['subscription_conflict', 'This browser subscription is already bound. Try again.'],
  ]) {
    let rejected = true;
    const f = fixture({
      api: async (path, options) => {
        if (options.method === 'POST' && rejected)
          throw Object.assign(new Error(message), { status: 409, code });
        return path === '/push/key' ? { public_key: key } : { ok: true };
      },
    });
    await f.client.setIdentity(person);
    assert.equal(await f.client.enable(), false);
    assert.equal(f.unauthorized.length, 0, code + ' does not invalidate the session');
    assert.equal(f.client.status().state, 'error');
    assert.equal(f.client.status().message, message);
    assert.equal(f.current(), null, 'an unsuccessful new subscription is cleaned up');
    rejected = false;
    assert.equal(await f.client.retry(), true);
    assert.equal(f.client.status().state, 'on');
    assert.equal(
      f.calls.filter((call) => call.options.method === 'POST').at(-1).options.data
        .expected_principal_id,
      person.id,
    );
  }
});

test('opt-in from another page restores without prompting and permission changes cannot leave a false on state', async () => {
  const f = fixture();
  await f.client.setIdentity(person);
  f.storage.set(preference(person.id), 'on');
  f.events.get('storage')({ key: preference(person.id), newValue: 'on' });
  await until(() => f.client.status().state === 'on');
  assert.equal(f.counts.permission, 0);
  f.environment.Notification.permission = 'default';
  assert.equal(f.client.status().state, 'off');
  f.environment.Notification.permission = 'denied';
  assert.equal(f.client.status().state, 'blocked');
  f.environment.Notification.permission = 'granted';
  assert.equal(f.client.status().state, 'on');
  f.storage.set(
    'openrelay.browser-push-owner',
    JSON.stringify({ principal_id: other.id, endpoint: 'https://fcm.googleapis.com/new-person' }),
  );
  assert.equal(f.client.status().state, 'off');
});

test('a stalled browser provider becomes retryable and a late unused subscription is removed', async () => {
  const pending = Promise.withResolvers(),
    f = fixture();
  f.environment.setTimeout = (callback) => setTimeout(callback, 10);
  f.controls.subscribe = () => pending.promise;
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.client.status().state, 'error');
  assert.match(f.client.status().message, /didn’t respond/);
  assert.equal(f.calls.filter((call) => call.options.method === 'POST').length, 0);
  pending.resolve(f.subscription());
  await until(() => f.counts.unsubscribe === 1);
  assert.equal(f.current(), null);
  assert.equal(f.client.status().state, 'error');
  f.controls.subscribe = null;
  assert.equal(await f.client.retry(), true);
  assert.equal(f.client.status().state, 'on');
});

test('retry reuses a pending provider request and late cleanup cannot remove the successful binding', async () => {
  const pending = Promise.withResolvers(),
    f = fixture();
  f.environment.setTimeout = (callback) => setTimeout(callback, 15);
  f.controls.subscribe = () => pending.promise;
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  const retry = f.client.retry();
  await settle();
  assert.equal(f.counts.subscribe, 1, 'no duplicate unabortable browser request');
  pending.resolve(f.subscription());
  assert.equal(await retry, true);
  await settle();
  assert.equal(f.counts.unsubscribe, 0);
  assert.ok(f.current());
  assert.equal(f.client.status().state, 'on');
});

test('a timed-out provider result cannot remove the same endpoint successfully claimed by another tab', async () => {
  const pending = Promise.withResolvers(),
    f = fixture();
  let lock = Promise.resolve();
  f.environment.navigator.locks = {
    request(name, run) {
      const next = lock.then(run);
      lock = next.catch(() => {});
      return next;
    },
  };
  f.environment.setTimeout = (callback) => setTimeout(callback, 10);
  f.controls.subscribe = () => (f.counts.subscribe === 1 ? pending.promise : f.subscription());
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  const second = f.make();
  await second.setIdentity(person);
  assert.equal(second.status().state, 'on');
  const claimed = f.current();
  pending.resolve(claimed);
  await settle();
  assert.equal(f.counts.unsubscribe, 0);
  assert.equal(f.current(), claimed);
  assert.equal(second.status().state, 'on');
});

test('service-worker startup failures and readiness timeouts remain retryable without false success', async () => {
  const f = fixture(),
    ready = Promise.withResolvers();
  f.environment.setTimeout = (callback) => setTimeout(callback, 10);
  f.registration.active = null;
  f.environment.navigator.serviceWorker.ready = ready.promise;
  await f.client.setIdentity(person);
  assert.equal(await f.client.enable(), false);
  assert.equal(f.client.status().state, 'error');
  assert.match(f.client.status().message, /starting notifications/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.counts.subscribe, 0);
  ready.resolve(f.registration);
  assert.equal(await f.client.retry(), true);
  const g = fixture(),
    register = g.environment.navigator.serviceWorker.register;
  g.environment.navigator.serviceWorker.register = async () => {
    throw new Error('Service worker unavailable');
  };
  await g.client.setIdentity(person);
  assert.equal(await g.client.enable(), false);
  assert.equal(g.client.status().state, 'error');
  assert.equal(g.calls.length, 0);
  g.environment.navigator.serviceWorker.register = register;
  assert.equal(await g.client.retry(), true);
});

test('live permission changes reconcile the real subscription without an automatic permission prompt', async () => {
  const f = fixture(),
    changes = new Map();
  f.environment.navigator.permissions = {
    query: async () => ({ addEventListener: (name, listener) => changes.set(name, listener) }),
  };
  const client = f.make();
  await client.setIdentity(person);
  await client.enable();
  await settle();
  f.environment.Notification.permission = 'denied';
  changes.get('change')();
  await settle();
  assert.equal(client.status().state, 'blocked');
  await f.current().unsubscribe();
  f.environment.Notification.permission = 'granted';
  changes.get('change')();
  await until(() => client.status().state === 'on');
  assert.equal(
    f.counts.subscribe,
    2,
    'restored permission verifies and recreates a missing subscription',
  );
  assert.equal(f.counts.permission, 0);
});

test('a permission-change event during the Enable prompt does not invalidate its own setup', async () => {
  const f = fixture({ permission: 'default' }),
    changes = new Map();
  f.environment.navigator.permissions = {
    query: async () => ({ addEventListener: (name, listener) => changes.set(name, listener) }),
  };
  const client = f.make();
  await client.setIdentity(person);
  await settle();
  f.controls.request = () => {
    f.environment.Notification.permission = 'granted';
    changes.get('change')();
    return 'granted';
  };
  assert.equal(await client.enable(), true);
  assert.equal(client.status().state, 'on');
  assert.equal(f.counts.subscribe, 1);
});

test('device preferences migrate once and remain isolated when storage is unavailable', async () => {
  const legacy = 'relay.browser-push.' + person.id;
  const f = fixture({ stored: [[legacy, 'on']] });
  await f.client.setIdentity(person);
  assert.equal(f.client.status().state, 'on');
  assert.equal(f.storage.has(legacy), false);
  assert.equal(f.storage.get(preference(person.id)), 'on');
  assert.equal(f.counts.permission, 0);

  const restricted = fixture();
  Object.defineProperty(restricted.environment, 'localStorage', {
    get() {
      throw new Error('Storage disabled');
    },
  });
  await restricted.client.setIdentity(person);
  assert.equal(await restricted.client.enable(), true);
  assert.equal(restricted.client.status().state, 'on');
  await restricted.client.setIdentity(other);
  assert.equal(restricted.client.status().state, 'off');
  assert.equal(restricted.current(), null);
  assert.equal(restricted.storage.size, 0);
});

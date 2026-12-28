import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as settle } from 'node:timers/promises';
import { simultaneous } from '../replay/simultaneous.mjs';

const code = await readFile(new URL('../../../public/sw.js', import.meta.url), 'utf8');
test('the worker caches nothing, takes over at once and deletes the retired offline-shell caches', async () => {
  const listeners = {},
    deleted = [],
    calls = [];
  runInNewContext(code, {
    URL,
    URLSearchParams,
    Response,
    AbortSignal,
    self: {
      location: { origin: 'https://openrelay.test' },
      addEventListener(name, handler) {
        listeners[name] = handler;
      },
      skipWaiting: async () => calls.push('skipWaiting'),
      clients: { claim: async () => calls.push('claim') },
    },
    caches: {
      keys: async () => ['openrelay-shell-0123456789abcdef', 'openrelay-shell-previous'],
      delete: async (key) => {
        deleted.push(key);
        return true;
      },
    },
  });
  assert.deepEqual(
    Object.keys(listeners).sort(),
    ['activate', 'install', 'notificationclick', 'push'],
    'no fetch handler: every request goes to the network',
  );
  listeners.install({});
  let work;
  listeners.activate({
    waitUntil(value) {
      work = value;
    },
  });
  await work;
  assert.deepEqual(deleted, ['openrelay-shell-0123456789abcdef', 'openrelay-shell-previous']);
  assert.deepEqual(calls, ['skipWaiting', 'claim']);
});

function pushWorker({
  principal = 'own_fixture',
  clients = [],
  notifications = [],
  responseStatus = 200,
  fetchError = null,
  beforeLookup,
  beforeVisible,
} = {}) {
  const listeners = {},
    opened = [],
    requested = [],
    origin = 'https://openrelay.test';
  runInNewContext(code, {
    get Date() {
      return Date;
    },
    URL,
    URLSearchParams,
    Response,
    AbortSignal,
    self: {
      location: { origin },
      addEventListener(name, handler) {
        listeners[name] = handler;
      },
      registration: {
        async showNotification(title, options) {
          notifications.push({ title, options });
        },
        async getNotifications({ tag }) {
          if (beforeVisible) await beforeVisible(tag);
          const current = notifications.findLast((n) => n.options.tag === tag);
          return current ? [{ title: current.title, ...current.options }] : [];
        },
      },
      clients: {
        async matchAll() {
          return clients;
        },
        async openWindow(url) {
          opened.push(url);
        },
      },
    },
    fetch: async (url, options) => {
      requested.push({ url, options });
      await beforeLookup?.(requested.length);
      if (fetchError) throw fetchError;
      return new Response(JSON.stringify({ principal: { id: principal, kind: 'owner' } }), {
        status: responseStatus,
      });
    },
  });
  return {
    notifications,
    opened,
    requested,
    setPrincipal(id) {
      principal = id;
    },
    async push(data, malformed = false) {
      let work;
      listeners.push({
        data: {
          json() {
            if (malformed) throw new Error('Invalid JSON');
            return data;
          },
        },
        waitUntil(value) {
          work = value;
        },
      });
      await work;
    },
    async click(data) {
      let work,
        closed = false;
      listeners.notificationclick({
        notification: {
          data,
          close() {
            closed = true;
          },
        },
        waitUntil(value) {
          work = value;
        },
      });
      await work;
      assert.equal(closed, true);
    },
  };
}
function windowClient({
  origin = 'https://openrelay.test',
  path = '/#thread=thr_team',
  navigateFails = false,
} = {}) {
  const item = {
    url: origin + path,
    focused: true,
    visibilityState: 'visible',
    signals: [],
    navigations: [],
    focusedCalls: 0,
    postMessage(data) {
      item.signals.push(data);
    },
    async navigate(url) {
      item.navigations.push(url);
      if (navigateFails) throw new Error('Window closed');
      return item;
    },
    async focus() {
      item.focusedCalls++;
      return item;
    },
  };
  return item;
}
const payload = {
  thread_id: 'thr_team',
  topic_id: 'msg_root',
  message_id: 'msg_reply',
  principal_id: 'own_fixture',
  language: 'en',
};

test('every push shows a private visible notification even in the focused conversation and coalesces by thread', async () => {
  const client = windowClient(),
    f = pushWorker({ clients: [client] });
  await f.push({
    ...payload,
    content: 'Private content must never appear here',
    sender_name: 'Private sender',
  });
  await f.push(payload);
  assert.equal(f.notifications.length, 2, 'focused pages do not silently consume push events');
  for (const notification of f.notifications) {
    assert.equal(notification.title, 'Relay');
    assert.equal(notification.options.tag, 'thr_team');
    assert.equal(notification.options.icon, '/icon-192.png');
    assert.equal(notification.options.badge, '/notification-badge.png');
    assert.doesNotMatch(JSON.stringify(notification), /Private content|Private sender/);
    assert.equal(
      notification.options.data.url,
      '/#thread=thr_team&topic=msg_root&message=msg_reply',
    );
  }
  assert.equal(f.notifications[1].options.silent, true);
  assert.equal(client.signals.length, 1);
  assert.equal(client.signals[0].type, 'mailbox_changed');
  assert.equal(client.signals[0].principal_id, 'own_fixture');
});

test('simultaneous pushes alert once per identity and keep both visible updates', async (t) => {
  const client = windowClient(),
    worker = pushWorker({ clients: [client] });
  await simultaneous(t)(() => worker.push(payload));
  await worker.push({ ...payload, principal_id: 'human_other' });
  assert.deepEqual(
    worker.notifications.map((n) => !!n.options.silent),
    [false, true, false],
  );
  assert.deepEqual(
    client.signals.map((n) => n.principal_id),
    ['own_fixture', 'human_other'],
  );
});

test('simultaneous notification clicks open one window and a later click still works', async (t) => {
  const f = pushWorker();
  const url = 'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_reply';
  await simultaneous(t)(() => f.click(payload));
  assert.deepEqual(f.opened, [url]);
  f.setPrincipal('human_other');
  await f.click(payload);
  assert.deepEqual(f.opened, [url, 'https://openrelay.test/']);
});

test('simultaneous clicks focus one tab once per identity and message', async (t) => {
  const twice = simultaneous(t);
  const client = windowClient();
  const f = pushWorker({ clients: [client] });
  await twice(() => f.click(payload));
  assert.equal(client.focusedCalls, 1);
  assert.equal(client.navigations.length, 1);
  await twice((i) => f.click({ ...payload, message_id: 'msg_' + i }));
  assert.equal(client.focusedCalls, 3);
  assert.deepEqual(
    client.navigations
      .slice(1)
      .map((url) => new URLSearchParams(new URL(url).hash.slice(1)).get('message'))
      .sort(),
    ['msg_0', 'msg_1'],
  );
  await twice((i) => f.click(i ? { ...payload, principal_id: 'human_other' } : payload));
  assert.equal(client.focusedCalls, 5);
  assert.equal(client.navigations.length, 4, 'only the matching identity may navigate');
});

test('malformed and older payloads still produce generic notifications without unsafe links', async () => {
  const f = pushWorker();
  await f.push(null, true);
  await f.push({ thread_id: 'thr_team', language: 'zh' });
  await f.push({
    thread_id: 'https://foreign.test/',
    topic_id: '<script>',
    message_id: { content: 'secret' },
    principal_id: 'bad principal',
    url: 'https://foreign.test/',
  });
  assert.equal(f.notifications.length, 3);
  assert.equal(f.notifications[0].options.data.url, '/');
  assert.equal(f.notifications[2].options.data.url, '/');
  assert.equal(f.notifications[2].options.data.message_id, null);
  assert.match(f.notifications[1].options.body, /^New message/);
  await f.click(f.notifications[1].options.data);
  assert.deepEqual(
    f.opened,
    ['https://openrelay.test/'],
    'legacy notifications have no identity proof and open only the generic app',
  );
});

test('notification click verifies the current identity before navigating to the exact reply', async () => {
  const client = windowClient(),
    f = pushWorker({ clients: [client] });
  await f.click(payload);
  assert.deepEqual(client.navigations, [
    'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_reply',
  ]);
  assert.equal(client.focusedCalls, 1);
  assert.deepEqual(f.opened, []);
  assert.equal(f.requested[0].url, '/api/v1/me');
  assert.equal(f.requested[0].options.credentials, 'same-origin');
  assert.equal(f.requested[0].options.cache, 'no-store');
  assert.equal(f.requested[0].options.redirect, 'error');
});

test('a changed or expired identity is never taken to another person’s notification target', async () => {
  for (const options of [
    { principal: 'human_other' },
    { responseStatus: 401 },
    { fetchError: new Error('Offline') },
  ]) {
    const client = windowClient(),
      f = pushWorker({ ...options, clients: [client] });
    await f.click(payload);
    assert.deepEqual(client.navigations, []);
    assert.equal(client.focusedCalls, 1);
    const closed = pushWorker(options);
    await closed.click(payload);
    assert.deepEqual(closed.opened, ['https://openrelay.test/']);
  }
});

test('notification clicks ignore supplied URLs and fall back when a previously open window closes', async () => {
  const foreign = windowClient({ origin: 'https://foreign.test' }),
    f = pushWorker({ clients: [foreign] });
  await f.click({ ...payload, url: 'https://foreign.test/steal?access_key=secret' });
  assert.deepEqual(f.opened, [
    'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_reply',
  ]);
  assert.deepEqual(foreign.navigations, []);
  const vanished = pushWorker({ clients: [windowClient({ navigateFails: true })] });
  await vanished.click(payload);
  assert.deepEqual(vanished.opened, [
    'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_reply',
  ]);
});

const richPayload = {
  ...payload,
  notification: {
    sender: 'Muse',
    conversation: 'Team',
    kind: 'group',
    preview: 'The research is ready — want to take a look? 👀',
  },
};

test('a stalled notification history read cannot delay another chat or reorder retries', async () => {
  const held = Promise.withResolvers(),
    client = windowClient(),
    inspected = [];
  const f = pushWorker({
    clients: [client],
    beforeVisible: (tag) => {
      inspected.push(tag);
      if (tag === 'thr_team') return held.promise;
    },
  });
  const first = { ...richPayload, message_seq: 10 };
  const last = { ...first, message_id: 'msg_next', message_seq: 11 };
  const other = { ...first, thread_id: 'thr_other', message_id: 'msg_other' };
  const done = Promise.all([f.push(first), f.push(last), f.push(first), f.push(other)]);
  try {
    await settle();
    assert.deepEqual(inspected, ['thr_team', 'thr_other']);
    assert.equal(client.signals.length, 1);
    assert.deepEqual(
      f.notifications.map((n) => n.options.tag),
      ['thr_other'],
    );
  } finally {
    held.resolve();
    await done;
  }
  assert.equal(client.signals.length, 3);
  assert.deepEqual(
    f.notifications.slice(1).map((n) => [n.options.data.message_seq, !!n.options.silent]),
    [
      [10, false],
      [11, false],
      [11, true],
    ],
  );
});

test('slow preview checks cannot block mailbox hints or alerts in another conversation', async () => {
  const client = windowClient(),
    held = Promise.withResolvers(),
    f = pushWorker({ clients: [client], beforeLookup: (n) => n === 1 && held.promise });
  const first = { ...richPayload, message_seq: 41 };
  const second = { ...richPayload, message_id: 'msg_next', message_seq: 42 };
  const other = { ...richPayload, thread_id: 'thr_other', message_id: 'msg_other' };
  const done = Promise.all([f.push(first), f.push(second), f.push(first), f.push(other)]);
  await settle();
  try {
    assert.equal(client.signals.length, 3, 'one hint per message, including queued updates');
    assert.doesNotMatch(JSON.stringify(client.signals), /Muse|research|preview|msg_/);
    assert.deepEqual(
      f.notifications.map((n) => n.options.tag),
      ['thr_other'],
    );
    assert.equal(f.requested.length, 2, 'only the first preview per thread is in flight');
    f.setPrincipal('human_other');
  } finally {
    held.resolve();
    await done;
  }
  const cards = f.notifications.slice(1);
  assert.deepEqual(
    cards.map((n) => n.options.data.message_seq),
    [41, 42, 42],
  );
  assert.deepEqual(
    cards.map((n) => !!n.options.silent),
    [false, false, true],
  );
  assert.doesNotMatch(JSON.stringify(cards), /Muse|research|preview/);
  assert.equal(client.signals.length, 3);
});

test('a burst bounds concurrent previews without delaying open windows', async () => {
  let inspected = 0;
  const reading = Promise.withResolvers(),
    client = windowClient(),
    held = Promise.withResolvers(),
    f = pushWorker({
      clients: [client],
      beforeLookup: () => held.promise,
      beforeVisible: () => {
        inspected++;
        return reading.promise;
      },
    });
  const done = Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      f.push({ ...richPayload, thread_id: 'thr_' + i, message_id: 'msg_' + i }),
    ),
  );
  try {
    await settle();
    assert.equal(inspected, 4);
    reading.resolve();
    await settle();
    assert.equal(client.signals.length, 10);
    assert.equal(f.requested.length, 4);
    assert.equal(f.notifications.length, 0);
  } finally {
    reading.resolve();
    held.resolve();
    await done;
  }
  assert.equal(f.notifications.length, 10);
  assert.equal(f.requested.length, 10);
});

test('a late duplicate cannot replace a newer notification or expose it after an account switch', async () => {
  const client = windowClient(),
    f = pushWorker({ clients: [client] });
  const newer = {
    ...richPayload,
    message_id: 'msg_latest',
    notification: { ...richPayload.notification, sender: 'Taylor', preview: 'The latest update' },
  };
  await f.push(richPayload);
  await f.push(newer);
  await f.push(richPayload);
  assert.equal(f.notifications.length, 3, 'even a duplicate must show a visible update');
  const latest = f.notifications.at(-1);
  assert.equal(latest.options.silent, true);
  assert.equal(latest.title, 'Taylor · Team');
  assert.equal(latest.options.body, newer.notification.preview);
  assert.equal(client.signals.length, 2);
  await f.click(latest.options.data);
  assert.deepEqual(client.navigations, [
    'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_latest',
  ]);
  f.setPrincipal('human_other');
  await f.push(richPayload);
  assert.equal(f.notifications.at(-1).title, 'Relay');
  assert.doesNotMatch(JSON.stringify(f.notifications.at(-1)), /research|Muse|Taylor|latest update/);
});

test('out-of-order pushes keep the newest reply across worker restarts', async () => {
  const first = pushWorker();
  await first.push({ ...richPayload, message_seq: 42 });
  const restarted = pushWorker({ notifications: first.notifications });
  await restarted.push({
    ...richPayload,
    message_seq: 41,
    message_id: 'msg_older',
    notification: { ...richPayload.notification, preview: 'Delayed by the network' },
  });
  const card = restarted.notifications.at(-1).options;
  assert.equal(card.silent, true);
  assert.equal(card.body, richPayload.notification.preview);
  assert.equal(card.data.message_id, richPayload.message_id);
  assert.equal(card.data.message_seq, 42);
  await restarted.push({ ...richPayload, message_id: 'msg_next', message_seq: 43 });
  assert.equal(restarted.notifications.at(-1).options.data.message_id, 'msg_next');
});

test('encrypted previews show sender, conversation and useful content only for the matching human', async () => {
  const client = windowClient(),
    f = pushWorker({ clients: [client] });
  await f.push(richPayload);
  assert.equal(f.notifications[0].title, 'Muse · Team');
  assert.equal(f.notifications[0].options.body, richPayload.notification.preview);
  assert.doesNotMatch(
    JSON.stringify(f.notifications[0].options.data),
    /research|Muse|notification/,
  );
  assert.doesNotMatch(JSON.stringify(client.signals), /research|Muse|preview/);
  assert.equal(f.requested[0].url, '/api/v1/me');
  assert.equal(f.requested[0].options.cache, 'no-store');
  assert.equal(f.requested[0].options.credentials, 'same-origin');
  assert.equal(f.requested[0].options.redirect, 'error');
  assert.ok(f.requested[0].options.signal instanceof AbortSignal);
  await f.push({
    ...richPayload,
    notification: { ...richPayload.notification, conversation: 'Muse', kind: 'direct' },
  });
  assert.equal(
    f.notifications[1].title,
    'Muse · Relay',
    'DM sender is not duplicated as a conversation title',
  );
  await f.click(f.notifications[0].options.data);
  assert.deepEqual(client.navigations, [
    'https://openrelay.test/#thread=thr_team&topic=msg_root&message=msg_reply',
  ]);
});

test('queued previews fall back to generic alerts after signout, identity change or failed verification', async () => {
  for (const options of [
    { principal: 'human_other' },
    { responseStatus: 401 },
    { fetchError: new Error('Offline') },
  ]) {
    const client = windowClient(),
      f = pushWorker({ ...options, clients: [client] });
    await f.push(richPayload);
    assert.equal(f.notifications.length, 1, 'WebKit still receives a visible notification');
    assert.equal(f.notifications[0].title, 'Relay');
    assert.doesNotMatch(JSON.stringify(f.notifications), /research|Muse|preview/);
    assert.doesNotMatch(JSON.stringify(client.signals), /research|Muse|preview/);
    await f.click(f.notifications[0].options.data);
    assert.deepEqual(client.navigations, []);
  }
});

test('malformed rich payloads do not expose partial content or bypass destination validation', async () => {
  const mutations = [
    { notification: 'unsafe' },
    { notification: {} },
    { notification: [] },
    { notification: { ...richPayload.notification, sender: 42 } },
    { notification: { ...richPayload.notification, preview: 'x'.repeat(241) } },
    { notification: { ...richPayload.notification, conversation: 'x'.repeat(81) } },
    { notification: { ...richPayload.notification, kind: 'unexpected' } },
    { notification: { ...richPayload.notification, preview: '\u202e\u0000' } },
    { notification: { ...richPayload.notification, preview: 'Malformed \ud800' } },
    { principal_id: null },
    { thread_id: 'https://attacker.test' },
    { message_id: null },
  ];
  for (const mutation of mutations) {
    const f = pushWorker();
    await f.push({ ...richPayload, ...mutation });
    assert.equal(f.notifications[0].title, 'Relay', JSON.stringify(mutation));
    assert.doesNotMatch(JSON.stringify(f.notifications[0]), /research|Muse|preview/);
    assert.equal(f.requested.length, 0, 'invalid presentation does not need a session lookup');
  }
});

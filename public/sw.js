/* Browser push only. Never cache anything; activation removes the caches of the retired offline shell. */
// @ts-check
/** The worker's own global scope, typed for the service worker events below. */
const sw = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
sw.addEventListener('install', () => sw.skipWaiting());

sw.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
      await sw.clients.claim();
    })(),
  ),
);

/** @param {Record<string, any>} [data] */
function notificationTarget(data = {}) {
  /** @param {unknown} value */
  const id = (value) =>
    typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : null;
  const candidate = id(data.thread_id),
    thread = candidate && /^thr_[A-Za-z0-9_-]+$/.test(candidate) ? candidate : null;
  const topic = id(data.topic_id),
    message = id(data.message_id),
    principal = id(data.principal_id);
  const route = new URLSearchParams();
  if (thread) {
    route.set('thread', thread);
    if (topic) route.set('topic', topic);
    if (message) route.set('message', message);
  }
  return {
    url: route.size ? '/#' + route : '/',
    thread_id: thread,
    topic_id: topic,
    message_id: message,
    message_seq:
      Number.isSafeInteger(data.message_seq) && data.message_seq > 0 ? data.message_seq : null,
    principal_id: principal,
  };
}

/** @param {ReturnType<typeof notificationTarget>} target */
async function notificationIdentityMatches(target) {
  if (!target.principal_id) return false;
  try {
    const response = await fetch('/api/v1/me', {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return false;
    const principal = (await response.json()).principal;
    return principal?.id === target.principal_id && ['owner', 'human'].includes(principal.kind);
  } catch {
    return false;
  }
}

/** A plain object, not null or an array. @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A preview needs a full target and a group or direct notification. @param {unknown} value @param {{ principal_id: string | null, thread_id: string | null, message_id: string | null }} target */
const presentable = (value, target) =>
  Boolean(target.principal_id && target.thread_id && target.message_id) &&
  isRecord(value) &&
  ['group', 'direct'].includes(value.kind);

/** Well-formed text of at most maximum characters on one line, or '' for anything else. @param {unknown} input @param {number} maximum */
function cleanText(input, maximum) {
  if (
    typeof input !== 'string' ||
    input.length > maximum * 2 ||
    Array.from(input).length > maximum ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(input)
  )
    return '';
  return input
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {Record<string,any>} data @param {ReturnType<typeof notificationTarget>} target */
function notificationPresentation(data, target) {
  const value = data.notification;
  if (!presentable(value, target)) return null;
  const sender = cleanText(value.sender, 80),
    conversation = cleanText(value.conversation, 80),
    preview = cleanText(value.preview, 240);
  if (!sender || !conversation || !preview) return null;
  return {
    title: value.kind === 'direct' ? sender + ' · Relay' : sender + ' · ' + conversation,
    body: preview,
  };
}

/** The push payload; older or malformed payloads give {} and a generic notification. @param {PushEvent} event */
function pushData(event) {
  try {
    const payload = event.data?.json();
    return isRecord(payload) ? payload : {};
  } catch {
    return {};
  }
}

/** Tells every open window that this identity's mailbox changed. @param {string | null} principal */
async function announceMailboxChange(principal) {
  const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    try {
      client.postMessage({ type: 'mailbox_changed', principal_id: principal });
    } catch {
      /* A tab can close between discovery and delivery. */
    }
  }
}

// WebKit requires a visible update even on a duplicate. Reuse the existing
// notification tag silently and send each message hint to open tabs only once.
/** @type {Set<string>} */
const announced = new Set();

/**
 * @param {ReturnType<typeof notificationTarget>} target
 * @param {string} tag
 */
async function visibleNotification(target, tag) {
  const visible = await sw.registration.getNotifications?.({ tag }).catch(() => []);
  return visible?.find(
    (n) =>
      n.data?.principal_id === target.principal_id &&
      n.data?.thread_id === target.thread_id &&
      n.data?.message_id,
  );
}

/**
 * @param {ReturnType<typeof notificationTarget>} target
 * @param {string} tag
 */
async function hintWindows(target, tag) {
  const id =
    target.message_id && target.principal_id && target.principal_id + ':' + target.message_id;
  const current = id ? await visibleNotification(target, tag) : undefined;
  const repeated = !!id && (announced.has(id) || current?.data.message_id === target.message_id);
  if (id) rememberNotification(id);
  if (!repeated) await announceMailboxChange(target.principal_id).catch(() => {});
  return { repeated, current };
}

/**
 * @param {ReturnType<typeof notificationTarget>} target
 * @param {Awaited<ReturnType<typeof hintWindows>>} history
 */
function newerNotification(target, { repeated, current }) {
  // The displayed notification survives a worker restart. For older payloads
  // without sequence numbers we can only recognize retries seen by this worker.
  const seq = current?.data.message_seq;
  const older =
    target.message_seq && Number.isSafeInteger(seq) ? target.message_seq < seq : repeated;
  return older && current?.data.message_id !== target.message_id ? current : null;
}

/**
 * @param {{data: Record<string, any>, target: ReturnType<typeof notificationTarget>, tag: string}} push
 * @param {Awaited<ReturnType<typeof hintWindows>>} history
 */
async function showPush({ data, target, tag }, history) {
  const newer = newerNotification(target, history);
  const candidate = notificationPresentation(data, target);
  // A queued alert can outlive sign-out or an account switch. Only the current
  // matching human session may reveal the encrypted preview on this device.
  const { title, body } =
    candidate && (await notificationIdentityMatches(target))
      ? (newer ?? candidate)
      : { title: 'Relay', body: 'New message. Tap to open the conversation.' };
  await sw.registration.showNotification(title, {
    body,
    tag,
    ...(history.repeated || newer ? { silent: true } : {}),
    icon: '/icon-192.png',
    badge: '/notification-badge.png',
    data: newer ? notificationTarget(newer.data) : target,
  });
}

/** @param {string} id */
function rememberNotification(id) {
  announced.add(id);
  if (announced.size <= 256) return;
  const oldest = announced.values().next();
  if (!oldest.done) announced.delete(oldest.value);
}

// Keep window hints independent of slow session checks and visible alerts.
// For each stage wait on the previous update for this tag before taking a
// slot, so a burst in one conversation cannot block all other conversations.
function slotPool() {
  /** @type {Array<()=>void>} */
  const waiting = [];
  let active = 0;
  /** @template T @param {() => Promise<T>} work */
  return async function run(work) {
    if (active < 4) active++;
    else await new Promise((resolve) => waiting.push(() => resolve(undefined)));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
const withHintSlot = slotPool();
const withAlertSlot = slotPool();
/** @type {Map<string, {hints: Promise<void>, pending: Promise<void>}>} */
const displaying = new Map();

sw.addEventListener('push', (event) => {
  const data = pushData(event);
  const target = notificationTarget(data);
  const tag = target.thread_id || 'openrelay';
  const previous = displaying.get(tag);
  const hinted = (previous?.hints ?? Promise.resolve()).then(() =>
    withHintSlot(() => hintWindows(target, tag)),
  );
  const hints = hinted.then(
    () => {},
    () => {},
  );
  const pending = hinted
    .then(async (history) => {
      if (previous) await previous.pending.catch(() => {});
      await withAlertSlot(async () => {
        // Another alert for this tag may have landed after the hint.
        if (previous) history.current = await visibleNotification(target, tag);
        await showPush({ data, target, tag }, history);
      });
    })
    .finally(() => {
      if (displaying.get(tag)?.pending === pending) displaying.delete(tag);
    });
  displaying.set(tag, { hints, pending });
  event.waitUntil(pending);
});

/** @param {ReturnType<typeof notificationTarget>} target */
async function openNotification(target) {
  // Notification clicks can arrive after sign-out or an account switch. Check
  // the current cookie session, and never take another identity to the old link.
  const matchingIdentity = await notificationIdentityMatches(target);
  const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = clients.find((item) => {
    try {
      return new URL(item.url).origin === sw.location.origin;
    } catch {
      return false;
    }
  });
  const url = new URL(matchingIdentity ? target.url : '/', sw.location.origin).href;
  if (client) {
    try {
      if (matchingIdentity && (await client.navigate(url)) === null)
        throw new Error('Window closed');
      await client.focus();
      return;
    } catch {
      /* Open a fresh window when the discovered one has closed. */
    }
  }
  await sw.clients.openWindow(url);
}

// Share only overlapping clicks. After success or failure, a later click must
// check the current identity and open windows again.
/** @type {Map<string, Promise<void>>} */
const opening = new Map();
sw.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = notificationTarget(event.notification.data || {});
  const key = JSON.stringify([target.principal_id, target.url]);
  let pending = opening.get(key);
  if (!pending) {
    pending = openNotification(target).finally(() => {
      opening.delete(key);
    });
    opening.set(key, pending);
  }
  event.waitUntil(pending);
});

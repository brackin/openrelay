// Encrypted browser Web Push delivery: the instance's VAPID keys, provider endpoint checks and
// bounded, rechecked sends to subscribed human recipients.
import { buildPushPayload } from '@block65/webcrypto-web-push';
import type { Env, Message } from '../types';
import { fail, validKey } from '../security';
import { notificationLabel, storedNotificationPreview } from './notification-preview';
import { exists, many, one, run, shape, text, num, type Decoded } from '../db';

const PUSH_CONCURRENCY = 8;
const isConfiguration = shape({ public_key: text, private_key: text });
type PushConfiguration = Decoded<typeof isConfiguration>;
const pushHostSuffixes = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
const supportedHost = (host: string) =>
  host === 'fcm.googleapis.com' || pushHostSuffixes.some((suffix) => host.endsWith(suffix));
/** A browser push service endpoint: HTTPS on the default port, without user info or fragment. */
export function pushEndpoint(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048)
    fail(400, 'invalid_subscription', 'Invalid push subscription.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(400, 'invalid_subscription', 'Invalid push subscription.');
  }
  const extras = [url.username, url.password, url.hash];
  if (
    url.protocol !== 'https:' ||
    !['', '443'].includes(url.port) ||
    extras.some((part) => part !== '') ||
    !supportedHost(url.hostname)
  )
    fail(400, 'invalid_subscription', 'Use a supported browser push service.');
  return url.href;
}

const storedConfiguration = (env: Env) =>
  one(env.DB, isConfiguration, 'SELECT public_key,private_key FROM push_configuration WHERE id=1');
/** A new VAPID key pair: the raw public key in base64url and the private JWK scalar. */
async function generatedConfiguration(): Promise<PushConfiguration> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('publicKey' in pair)) throw new Error('Key generation failed');
  const publicRaw = await crypto.subtle.exportKey('raw', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (!(publicRaw instanceof ArrayBuffer) || !('d' in privateJwk) || !privateJwk.d)
    throw new Error('Key export failed');
  return { public_key: Buffer.from(publicRaw).toString('base64url'), private_key: privateJwk.d };
}
export async function configuration(env: Env): Promise<PushConfiguration> {
  const stored = storedConfiguration(env);
  if (stored) return stored;
  const generated = await generatedConfiguration();
  // Another request may initialize during key generation. Always return the stored winning pair,
  // never an unstored one: subscriptions made under a key the server cannot reproduce would fail silently.
  run(
    env.DB,
    'INSERT OR IGNORE INTO push_configuration(id,public_key,private_key) VALUES(1,?,?)',
    generated.public_key,
    generated.private_key,
  );
  const winner = storedConfiguration(env);
  if (!winner) throw new Error('Push configuration missing after insert.');
  return winner;
}

type PushMessage = Pick<Message, 'id' | 'topic_root_id'>;
type Subscription = {
  generation: string;
  endpoint_hash: string;
  principal_id: string;
  token_id: string;
};
const retryable = (status: number) => status === 408 || status === 429 || status >= 500;
const deferred = (status: number | null = null, attempts = 0) =>
  console.warn(JSON.stringify({ code: 'browser_push_deferred', status, attempts }));
const forget = (env: Env, row: Subscription) =>
  run(
    env.DB,
    'DELETE FROM push_subscriptions WHERE endpoint_hash=? AND token_id=? AND generation=?',
    row.endpoint_hash,
    row.token_id,
    row.generation,
  );

/** POSTs one push, returning the provider's status, or null when it could not be reached. */
async function post(
  send: typeof fetch,
  endpoint: string,
  payload: RequestInit,
): Promise<number | null> {
  let response: Response | undefined;
  try {
    response = await send(endpoint, {
      ...payload,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    return response.status;
  } catch {
    return null;
  } finally {
    // Push providers return status only for our purposes. Release their
    // response streams on every path, including retries and stale endpoints.
    await response?.body?.cancel().catch(() => {});
  }
}
/** One encrypted push for one subscription. */
type Push = {
  row: Subscription;
  endpoint: string;
  payload: RequestInit;
  seq: number | undefined;
};
/** Whether the push is still wanted: a retry must not resurrect a subscription disabled while the
 * first attempt was in flight, or alert for a deleted or already read message. An invalid session's
 * subscription is forgotten. */
function wanted(env: Env, { row, seq }: Push) {
  if (
    !exists(
      env.DB,
      'SELECT 1 FROM push_subscriptions WHERE endpoint_hash=? AND token_id=? AND generation=?',
      row.endpoint_hash,
      row.token_id,
      row.generation,
    )
  )
    return false;
  if (!validKey(env, 'session', { principal: row.principal_id, token: row.token_id })) {
    forget(env, row);
    return false;
  }
  return (
    seq === undefined ||
    exists(
      env.DB,
      `SELECT 1 FROM deliveries d JOIN messages m ON m.seq=d.message_seq
      WHERE d.message_seq=? AND d.recipient_id=? AND d.wake_requested=1
      AND NOT EXISTS (SELECT 1 FROM browser_message_reads r
        WHERE r.principal_id=d.recipient_id AND r.message_seq=d.message_seq)`,
      seq,
      row.principal_id,
    )
  );
}
/** What a provider's status (null when unreachable) means for the push. */
function outcome(status: number | null) {
  if (status === 404 || status === 410) return 'gone';
  if (status === null || retryable(status)) return 'transient';
  return status >= 200 && status < 300 ? 'sent' : 'refused';
}
/** Sends one encrypted push, once more after a transient failure. A gone endpoint is forgotten. */
async function deliver(env: Env, push: Push, send: typeof fetch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!wanted(env, push)) return;
    const status = await post(send, push.endpoint, push.payload);
    const result = outcome(status);
    if (result === 'gone') {
      if (
        forget(env, push.row) &&
        !exists(
          env.DB,
          'SELECT 1 FROM push_subscriptions WHERE principal_id=?',
          push.row.principal_id,
        )
      )
        console.warn(
          JSON.stringify({
            code: 'push_subscription_retired',
            principal_id: push.row.principal_id,
            status,
          }),
        );
      return;
    }
    if (result === 'sent') return;
    if (result === 'refused' || attempt === 1) return deferred(status, attempt + 1);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const isPushSubscription = shape({
  generation: text,
  endpoint_hash: text,
  principal_id: text,
  token_id: text,
  endpoint: text,
  p256dh: text,
  auth: text,
});
/** The recipients' subscriptions, if they are enabled humans with unrevoked sessions; newest first. */
function humanSubscriptions(env: Env, recipients: string[]) {
  return many(
    env.DB,
    isPushSubscription,
    `SELECT s.* FROM push_subscriptions s JOIN tokens t ON t.id=s.token_id JOIN principals p ON p.id=s.principal_id
    WHERE s.principal_id IN (${recipients.map(() => '?').join(',')}) AND p.active=1 AND p.kind IN ('owner','human') AND t.revoked_at IS NULL
    ORDER BY s.updated_at DESC`,
    ...recipients,
  );
}
const isSnapshot = shape({
  seq: num,
  sender_id: text,
  type: text,
  content: text,
  sender_name: text,
  title: text,
  kind: text,
});
type Snapshot = Decoded<typeof isSnapshot>;
/** The committed message, never caller-supplied preview fields. */
function committedMessage(env: Env, message: PushMessage, thread: string) {
  return one(
    env.DB,
    isSnapshot,
    `SELECT m.seq,m.sender_id,m.type,m.content,p.name AS sender_name,t.title,t.kind
    FROM messages m JOIN principals p ON p.id=m.sender_id JOIN threads t ON t.id=m.thread_id
    WHERE m.id=? AND m.thread_id=?`,
    message.id,
    thread,
  );
}
/** Sequence orders alerts even if a provider delivers an older push last. */
function sharedFields(snapshot: Snapshot | null, message: PushMessage | undefined) {
  const notification = snapshot && {
    sender: notificationLabel(snapshot.sender_name),
    conversation: notificationLabel(
      snapshot.kind === 'direct' ? snapshot.sender_name : snapshot.title,
    ),
    kind: snapshot.kind,
    preview: storedNotificationPreview(snapshot.type, snapshot.content),
  };
  const topic = message?.topic_root_id ?? '';
  return {
    ...(snapshot ? { notification, message_seq: snapshot.seq } : {}),
    ...(message ? { message_id: message.id, ...(topic === '' ? {} : { topic_id: topic }) } : {}),
  };
}
/** A message push goes only to recipients asked for attention, never to its sender. */
const unaddressed = (env: Env, snapshot: Snapshot, row: Subscription) =>
  snapshot.sender_id === row.principal_id ||
  !exists(
    env.DB,
    'SELECT 1 FROM deliveries WHERE message_seq=? AND recipient_id=? AND wake_requested=1',
    snapshot.seq,
    row.principal_id,
  );
/** Runs `work` for each item, PUSH_CONCURRENCY at a time. */
async function eachConcurrently<T>(items: T[], work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PUSH_CONCURRENCY, items.length) }, async () => {
      for (let item = items[next++]; item !== undefined; item = items[next++]) await work(item);
    }),
  );
}

type Device = Decoded<typeof isPushSubscription>;
type PushOptions = {
  thread: string;
  origin: string;
  send?: typeof fetch;
  // Only a committed delivery supplies a sequence. Generic alerts can still carry a topic link.
  message?: PushMessage & Partial<Pick<Message, 'seq'>>;
};
const inFlight = new WeakMap<Env['DB'], Map<string, Promise<void>>>();

export async function notifyPush(env: Env, recipients: string[], options: PushOptions) {
  if (!recipients.length) return;
  const subscriptions = humanSubscriptions(env, recipients);
  if (!subscriptions.length) return;
  const { message, thread } = options;
  const snapshot = message ? committedMessage(env, message, thread) : null;
  // A committed message must never fall back to a generic alert after deletion.
  if (message?.seq !== undefined && message.seq !== snapshot?.seq) return;
  if (!snapshot) return sendBatch(env, subscriptions, { ...options, snapshot });
  return sendMessageBatch(env, subscriptions, { ...options, snapshot });
}

// Reserve the whole batch before yielding to encryption. A second job may overlap only
// some devices, including devices still waiting for a worker slot. Join their retries too.
async function sendMessageBatch(
  env: Env,
  subscriptions: Device[],
  options: PushOptions & { snapshot: Snapshot },
) {
  const pending = inFlight.get(env.DB) ?? new Map<string, Promise<void>>();
  inFlight.set(env.DB, pending);
  const key = (row: Device) =>
    JSON.stringify([options.snapshot.seq, row.endpoint_hash, row.generation]);
  const jobs = new Set<Promise<void>>();
  const fresh = subscriptions.filter((row) => {
    const active = pending.get(key(row));
    if (active) jobs.add(active);
    return !active;
  });
  if (fresh.length) {
    const job = sendBatch(env, fresh, options).finally(() => {
      for (const row of fresh) pending.delete(key(row));
    });
    for (const row of fresh) pending.set(key(row), job);
    jobs.add(job);
  }
  await Promise.all(jobs);
}

// The query returns newest devices first. When slots are scarce, try
// one device per recipient before any second device, in that same order.
function sharePushSlots(subscriptions: Device[]) {
  if (subscriptions.length <= PUSH_CONCURRENCY) return subscriptions;
  const counts = new Map<string, number>();
  const rounds: Device[][] = [];
  for (const row of subscriptions) {
    const rank = counts.get(row.principal_id) ?? 0;
    (rounds[rank] ??= []).push(row);
    counts.set(row.principal_id, rank + 1);
  }
  return rounds.flat();
}

async function sendBatch(
  env: Env,
  subscriptions: Device[],
  { thread, origin, send = fetch, message, snapshot }: PushOptions & { snapshot: Snapshot | null },
) {
  const shared = sharedFields(snapshot, message);
  const config = await configuration(env);
  await eachConcurrently(sharePushSlots(subscriptions), async (row) => {
    try {
      const endpoint = pushEndpoint(row.endpoint);
      if (snapshot && unaddressed(env, snapshot, row)) return;
      const payload = await buildPushPayload(
        {
          data: JSON.stringify({
            thread_id: thread,
            principal_id: row.principal_id,
            ...shared,
          }),
          options: { ttl: 3600 },
        },
        { endpoint, expirationTime: null, keys: { p256dh: row.p256dh, auth: row.auth } },
        { subject: origin, publicKey: config.public_key, privateKey: config.private_key },
      );
      await deliver(env, { row, endpoint, payload, seq: snapshot?.seq }, send);
    } catch {
      deferred();
    }
  });
}

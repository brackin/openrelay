// Browser Web Push API: the public VAPID key and human subscriptions. Delivery is in push-delivery.ts.
import { beginWrite, checkVersion } from '../write-receipts';
import type { SignedIn } from '../operations';
import * as z from 'zod/v4';
import type { Env } from '../types';
import { fail, hash, validKey } from '../security';
import { count, exists, many, one, run, tx, shape, text, record } from '../db';
import {
  documented,
  expectedPrincipal,
  ifMatch,
  receiptHeader,
  operation,
  reply,
  type Operation,
} from '../operations';
import { id, Ok } from '../api-schemas';
import { configuration, pushEndpoint } from './push-delivery';

const MAX_SUBSCRIPTIONS = 16;
const decode = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (character) =>
    character.charCodeAt(0),
  );

function encryptionKey(value: unknown, length: number): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value))
    fail(400, 'invalid_subscription', 'Invalid push encryption key.');
  try {
    const bytes = decode(value);
    if (bytes.length !== length || (length === 65 && bytes[0] !== 4))
      throw new Error('Invalid key length or format');
    return value;
  } catch {
    fail(400, 'invalid_subscription', 'Invalid push encryption key.');
  }
}

function pruneInvalidSubscriptions(env: Env, principal: string) {
  // Revoked, expired or withdrawn sessions can leave endpoints behind without a
  // final browser unsubscribe. Reclaim those slots while preserving live devices.
  const results = many(
    env.DB,
    shape({ token_id: text }),
    'SELECT DISTINCT token_id FROM push_subscriptions WHERE principal_id=?',
    principal,
  );
  for (const session of results) {
    if (!validKey(env, 'session', { principal, token: session.token_id }))
      run(
        env.DB,
        'DELETE FROM push_subscriptions WHERE principal_id=? AND token_id=?',
        principal,
        session.token_id,
      );
  }
}

/** The subscription's encryption keys. The point is validated before storing it, not during a future delivery. */
async function subscriptionKeys(value: unknown) {
  const keys = record(value) ? value : undefined;
  const p256dh = encryptionKey(keys?.p256dh, 65),
    auth = encryptionKey(keys?.auth, 16);
  try {
    await crypto.subtle.importKey(
      'raw',
      decode(p256dh),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
  } catch {
    fail(400, 'invalid_subscription', 'Invalid push encryption key.');
  }
  return { p256dh, auth };
}
/** A checked browser subscription, bound to the session that registered it. */
type NewSubscription = {
  endpoint: string;
  p256dh: string;
  auth: string;
  token: string;
};
/** Saves a human's new subscription, or refreshes an existing one even at the limit. */
function saveSubscription(c: SignedIn, subscription: NewSubscription, observed: string | null) {
  const {
    env,
    p: { id: principal },
  } = c;
  const digest = hash(subscription.endpoint);
  return tx(env.DB, () => {
    if (!validKey(env, 'session', { principal, token: subscription.token }))
      fail(401, 'unauthorized', changed);
    beginWrite(c, subscription);
    const existing = one(
      env.DB,
      shape({ principal_id: text, generation: text }),
      'SELECT principal_id,generation FROM push_subscriptions WHERE endpoint_hash=?',
      digest,
    );
    if (existing && existing.principal_id !== principal)
      fail(409, 'subscription_conflict', 'This browser subscription belongs to another identity.');
    if ((existing?.generation ?? null) !== observed)
      fail(409, 'version_conflict', 'This subscription changed. Refresh notification settings.');
    checkVersion(c.request, observed ?? '0');
    const generation = crypto.randomUUID();
    pruneInvalidSubscriptions(env, principal);
    // Pruning may have removed this endpoint's stale row, which then counts as new.
    if (
      !exists(env.DB, 'SELECT 1 FROM push_subscriptions WHERE endpoint_hash=?', digest) &&
      count(
        env.DB,
        'SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id=?',
        principal,
      ) >= MAX_SUBSCRIPTIONS
    )
      fail(
        409,
        'subscription_limit',
        'Remove an old notification subscription before adding another.',
      );
    run(
      env.DB,
      `INSERT INTO push_subscriptions(endpoint_hash,principal_id,token_id,endpoint,p256dh,auth,updated_at,generation) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(endpoint_hash) DO UPDATE SET generation=excluded.generation,token_id=excluded.token_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at`,
      digest,
      principal,
      subscription.token,
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      new Date().toISOString(),
      generation,
    );
    return generation;
  });
}

const changed = 'Your signed-in identity changed. Reopen notification settings.';
const endpointDocs = { type: 'string', minLength: 1, maxLength: 2048 };
const cookieWrites =
  'Human browser-session cookie only; any Authorization header is refused. Cookie writes require same-origin Origin. ';
const identityCheck =
  'Optional expected_principal_id must match the current identity or returns 409 identity_changed before mutation.';
const publicKey = operation({
  method: 'GET',
  path: '/push/key',
  auth: 'browser',
  identity: changed,
  query: z.object({
    expected_principal_id: expectedPrincipal().describe(
      'Optional identity fence, supplied once. A different current identity returns 409 identity_changed before accessing the push configuration.',
    ),
  }),
  summary: 'Get this instance’s browser push public key',
  description:
    'Human browser-session cookie only; any Authorization header is refused. GET may omit Origin; a supplied Origin must match. Optional expected_principal_id lets a browser verify its identity before changing its local subscription; a mismatch returns 409 identity_changed, duplicates return 400 invalid_field. Generated automatically; private key never leaves instance storage.',
  responses: z.object({ public_key: z.string().min(1).max(256) }),
  run: async ({ env }) => reply({ public_key: (await configuration(env)).public_key }),
});
const subscribe = operation({
  headers: { ...receiptHeader, ...ifMatch('subscription generation, or 0 if absent') },
  method: 'POST',
  path: '/push/subscriptions',
  auth: 'browser',
  identity: changed,
  // run() checks the endpoint, then the keys, with the refusals push has always given.
  body: z
    .object({
      endpoint: documented(endpointDocs),
      keys: documented({
        type: 'object',
        properties: {
          p256dh: { type: 'string', minLength: 1, maxLength: 128 },
          auth: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['p256dh', 'auth'],
      }),
      expected_principal_id: id.optional(),
    })
    .meta({ required: ['endpoint', 'keys'] }),
  summary: 'Enable browser background notifications',
  description:
    cookieWrites +
    'Uses this browser’s PushManager subscription, never a hand-entered key. ' +
    identityCheck +
    ' At most 16 subscriptions per human; invalid session bindings are reclaimed before checking this limit, while live devices remain registered. ' +
    'A new endpoint beyond the limit returns 409 subscription_limit; an endpoint owned by another human returns 409 subscription_conflict. ' +
    'Existing endpoints may be refreshed at the limit.',
  responses: { 201: { schema: Ok.extend({ generation: z.uuid() }) } },
  async run(c, { body: input }) {
    const { env, identity } = c;
    const endpoint = pushEndpoint(input.endpoint);
    const observed =
      one(
        env.DB,
        shape({ generation: text }),
        'SELECT generation FROM push_subscriptions WHERE endpoint_hash=?',
        hash(endpoint),
      )?.generation ?? null;
    const keys = await subscriptionKeys(input.keys);
    await configuration(env);
    const generation = saveSubscription(
      c,
      {
        endpoint,
        ...keys,
        token: identity.tokenId,
      },
      observed,
    );
    return reply({ ok: true as const, generation }, 201);
  },
});
const unsubscribe = operation({
  headers: ifMatch('subscription generation'),
  once: true,
  method: 'DELETE',
  path: '/push/subscriptions',
  auth: 'browser',
  identity: changed,
  body: z
    .object({ endpoint: documented(endpointDocs), expected_principal_id: id.optional() })
    .meta({ required: ['endpoint'] }),
  summary: 'Remove this browser notification subscription',
  description:
    cookieWrites + identityCheck + ' Signing out also removes the session’s subscriptions.',
  responses: Ok,
  run({ env, p, identity, request }, { body }) {
    const endpoint = hash(pushEndpoint(body.endpoint));
    const current = one(
      env.DB,
      shape({ generation: text }),
      'SELECT generation FROM push_subscriptions WHERE endpoint_hash=? AND principal_id=? AND token_id=?',
      endpoint,
      p.id,
      identity.tokenId,
    );
    if (current) checkVersion(request, current.generation);
    run(
      env.DB,
      'DELETE FROM push_subscriptions WHERE endpoint_hash=? AND principal_id=? AND token_id=?',
      endpoint,
      p.id,
      identity.tokenId,
    );
    return reply({ ok: true as const });
  },
});
export const pushOperations: Operation[] = [publicKey, subscribe, unsubscribe];
/** Any other push path or method. */
export function otherPushRequests({ path }: { path: string }): never {
  if (path === '/push/subscriptions') fail(405, 'method_not_allowed', 'Use POST or DELETE.');
  fail(404, 'not_found', 'Push endpoint not found.');
}

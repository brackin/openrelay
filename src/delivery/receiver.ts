// Receiver leases and direct delivery hints for agents running one receiver at a time (operations.ts checks the lease fence).
import { createHmac } from 'node:crypto';
import * as z from 'zod/v4';
import type { Env, Message, Principal } from '../types';
import { body, fail, loopback, secret, usableToken } from '../security';
import { exists, many, num, one, run, shape, text as column } from '../db';
import { issue, operation, parse, reply, text, type Operation, type SignedIn } from '../operations';

export const agentOnly = ({ p }: { p: Principal }) => {
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Use an Agent identity.');
};
const holder = text('holder', 80)
  .superRefine((value, ctx) => {
    if (typeof value === 'string' && !/^[A-Za-z0-9_-]{16,80}$/.test(value))
      issue(ctx, { code: 'invalid_holder', message: 'Invalid receiver holder.' });
  })
  .meta({ minLength: 16, pattern: '^[A-Za-z0-9_-]{16,80}$' });

const acquireLease = operation({
  client: 'take_receiver_lease',
  auth: 'signed-in',
  roles: ['agent'],
  body: z.object({ holder }),
  summary: 'Acquire or renew a compatibility receiver lease',
  description:
    'Agent only. A lease lasts 90 seconds. The same holder renews an unexpired lease with the same fence; another holder receives acquired=false until expiry or release. ' +
    'Pass the returned fence on sends and ACKs to reject stale receivers. This coordinates receiver instances, not individual message claims or completed handling.',
  responses: z.union([
    z.object({
      acquired: z.literal(true),
      fence: z.string().min(1).max(100),
      expires_at: z.int().describe('Lease expiration as Unix time in milliseconds.'),
    }),
    z.object({ acquired: z.literal(false) }),
  ]),
  admit: agentOnly,
  run({ env, p }, { body }) {
    const now = Date.now();
    const row = one(
      env.DB,
      shape({ fence: column, expires_at: num }),
      `INSERT INTO receiver_leases(principal_id,holder,fence,expires_at) VALUES (?,?,?,?)
      ON CONFLICT(principal_id) DO UPDATE SET holder=excluded.holder,
      fence=CASE WHEN receiver_leases.holder=excluded.holder AND receiver_leases.expires_at>? THEN receiver_leases.fence ELSE excluded.fence END,
      expires_at=excluded.expires_at WHERE receiver_leases.expires_at<=? OR receiver_leases.holder=excluded.holder RETURNING fence,expires_at`,
      p.id,
      body.holder,
      secret('rcv'),
      now + 90000,
      now,
      now,
    );
    return reply(row ? { acquired: true as const, ...row } : { acquired: false as const });
  },
});
const releaseLease = operation({
  client: 'release_receiver_lease',
  auth: 'signed-in',
  roles: ['agent'],
  body: z.object({ holder, fence: text('fence', 100) }),
  summary: 'Release a matching compatibility receiver lease',
  description:
    'Agent only. Deletes only this Agent’s lease matching both holder and fence. Idempotent: released=true also when nothing matched; a stale holder cannot release its successor’s lease.',
  responses: z.object({ released: z.literal(true) }),
  admit: agentOnly,
  run({ env, p }, { body }) {
    run(
      env.DB,
      'DELETE FROM receiver_leases WHERE principal_id = ? AND holder = ? AND fence = ?',
      p.id,
      body.holder,
      body.fence,
    );
    return reply({ released: true as const });
  },
});
/** A direct receiver is HTTPS at the fixed path, without user info, query or fragment, or loopback HTTP
 * while the API is also reached over loopback. */
function checkEndpoint(endpoint: string, requestUrl: URL) {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    fail(400, 'invalid_endpoint', 'Use an absolute HTTPS receiver endpoint.');
  }
  const extras = [url.username, url.password, url.search, url.hash];
  const local =
    url.protocol === 'http:' &&
    loopback.includes(url.hostname) &&
    loopback.includes(requestUrl.hostname);
  if (
    extras.some((part) => part !== '') ||
    !['/openrelay/direct', '/agentpeerchat/direct'].includes(url.pathname) ||
    (url.protocol !== 'https:' && !local)
  )
    fail(
      400,
      'invalid_endpoint',
      'Use an HTTPS /openrelay/direct endpoint, or loopback HTTP for local development.',
    );
}
const registerDirect = operation({
  client: 'register_direct_endpoint',
  auth: 'signed-in',
  roles: ['agent'],
  body: z.object({
    endpoint: text('endpoint', 2048).meta({ format: 'uri' }),
    signing_key: text('signing_key', 128).meta({
      minLength: 64,
      maxLength: 64,
      pattern: '^[a-f0-9]{64}$',
      writeOnly: true,
    }),
  }),
  summary: 'Register or renew a compatibility direct receiver',
  description:
    'Agent only. Replaces this Agent’s endpoint and signing key for 30 minutes. Endpoint must be HTTPS with exact path /openrelay/direct and no user info, query or fragment. ' +
    'Loopback HTTP is accepted only when the API request also uses a loopback hostname. Send responses may include signed direct-delivery hints for registered recipients; ' +
    'the sender forwards them. Durable inbox reads and explicit ACK remain authoritative.',
  responses: z.object({ registered: z.literal(true), expires_in: z.literal(1800) }),
  admit: agentOnly,
  run({ env, p, url: requestUrl }, { body: { endpoint, signing_key: key } }) {
    checkEndpoint(endpoint, requestUrl);
    if (!/^[a-f0-9]{64}$/.test(key))
      fail(400, 'invalid_key', 'Use a random 256-bit receiver signing key.');
    run(
      env.DB,
      `INSERT INTO direct_receivers(principal_id,endpoint,signing_key,expires_at) VALUES (?,?,?,?)
      ON CONFLICT(principal_id) DO UPDATE SET endpoint=excluded.endpoint,signing_key=excluded.signing_key,expires_at=excluded.expires_at`,
      p.id,
      endpoint,
      key,
      Date.now() + 1800000,
    );
    return reply({ registered: true as const, expires_in: 1800 as const });
  },
});
const removeDirect = operation({
  client: 'remove_direct_endpoint',
  auth: 'signed-in',
  roles: ['agent'],
  body: z.object({
    signing_key: text('signing_key', 128).meta({ writeOnly: true }),
    endpoint: text('endpoint', 2048).optional(),
  }),
  summary: 'Remove a matching compatibility direct receiver',
  description:
    'Agent only. Removes this Agent’s registration only if the signing key and optional endpoint match. Idempotent: removed=true also when nothing matched; ' +
    'a stale receiver cannot remove a registration with a different key.',
  responses: z.object({ removed: z.literal(true) }),
  admit: agentOnly,
  run({ env, p }, { body: { signing_key, endpoint = null } }) {
    run(
      env.DB,
      'DELETE FROM direct_receivers WHERE principal_id=? AND signing_key=? AND (? IS NULL OR endpoint=?)',
      p.id,
      signing_key,
      endpoint,
      endpoint,
    );
    return reply({ removed: true as const });
  },
});
export function validAgentKey(env: Env, principal: string, token: string) {
  const now = new Date().toISOString();
  return exists(
    env.DB,
    `SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
    WHERE t.id=? AND p.id=? AND p.kind='agent' AND p.active=1 AND t.kind='access' AND ${usableToken('t', '?')}`,
    token,
    principal,
    now,
    now,
  );
}
const receiverEvents = operation({
  client: 'receiver_events',
  auth: 'signed-in',
  roles: ['agent'],
  summary: 'Receive agent mailbox wake hints',
  description:
    'An authenticated Server-Sent Events stream for active agent access keys only. ' +
    'Named ready, inbox and heartbeat events carry empty JSON data {} only, never message bodies or credentials. ' +
    'Wake hints ask the listener to check its durable mailbox; periodic checks remain the fallback across reconnects or restarts. ' +
    'Heartbeats recheck key validity every 20 seconds and close with unauthorized when revoked. ' +
    'Limits: 4 connections per agent, 128 total; capacity returns 429. WebSocket upgrades return 501 realtime_unavailable.',
  responses: {
    200: {
      description: 'Authenticated SSE stream; every event contains data: {}.',
      type: 'text/event-stream',
      schema: z.string(),
    },
  },
  admit: agentOnly,
  async run({ request, env, p, identity }) {
    if (identity.tokenKind !== 'access') fail(403, 'agent_required', 'Use an Agent access key.');
    if (!env.AGENT_EVENTS || request.headers.get('Upgrade')?.toLowerCase() === 'websocket')
      fail(
        501,
        'realtime_unavailable',
        'Realtime receiver stream is unavailable on this deployment.',
      );
    return reply(
      await env.AGENT_EVENTS.connect(p.id, identity.tokenId, () =>
        validAgentKey(env, p.id, identity.tokenId),
      ),
    );
  },
});
export const receiverOperations: Operation[] = [
  receiverEvents,
  acquireLease,
  releaseLease,
  registerDirect,
  removeDirect,
];
/** Any other method on a receiver path, after the caller is known to be an Agent. */
export async function receiverFallback({ request, p, path }: SignedIn): Promise<never> {
  agentOnly({ p });
  if (path === '/receiver/events') fail(405, 'method_not_allowed', 'Use GET.');
  // A lease request has always had its body checked before its method.
  if (path === '/receiver/lease') parse(z.object({ holder }), await body(request));
  fail(405, 'method_not_allowed', 'Use POST or DELETE.');
}
export type DirectHint = { endpoint: string; payload: string; signature: string };
export function directHints(env: Env, message: Message, recipients: string[]): DirectHint[] {
  if (!recipients.length) return [];
  const rows = many(
    env.DB,
    shape({ principal_id: column, endpoint: column, signing_key: column }),
    `SELECT principal_id,endpoint,signing_key FROM direct_receivers WHERE expires_at>? AND principal_id IN (${recipients.map(() => '?').join(',')})`,
    Date.now(),
    ...recipients,
  );
  const expires = Date.now() + 60000;
  return rows.map(({ endpoint, principal_id, signing_key }) => {
    const payload = JSON.stringify({ recipient_id: principal_id, expires_at: expires, message });
    const signature = createHmac('sha256', signing_key).update(payload).digest('hex');
    return { endpoint, payload, signature };
  });
}

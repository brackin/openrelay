// Receiver leases and SSE wake stream for agents running one receiver at a time (operations.ts checks the lease fence).
import * as z from 'zod/v4';
import type { Principal } from '../types';
import { body, fail, secret, validKey } from '../security';
import { exists, num, one, run, shape, text as column } from '../db';
import {
  receiverWrite,
  identifier,
  issue,
  operation,
  parse,
  reply,
  text,
  type Operation,
  type SignedIn,
} from '../operations';

export const agentOnly = ({ p }: { p: Principal }) => {
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Use an Agent identity.');
};
export const holder = text('holder', 80)
  .superRefine((value, ctx) => {
    if (typeof value === 'string' && !/^[A-Za-z0-9_-]{16,80}$/.test(value))
      issue(ctx, { code: 'invalid_holder', message: 'Invalid receiver holder.' });
  })
  .meta({ minLength: 16, pattern: '^[A-Za-z0-9_-]{16,80}$' });

// Called inside the same transaction as the fence and optional delivery claim.
export function acquireReceiver({ env, p }: SignedIn, holderId: string, working?: string) {
  if (
    exists(
      env.DB,
      'SELECT 1 FROM retired_receivers WHERE principal_id=? AND holder=?',
      p.id,
      holderId,
    )
  )
    return null;
  const now = Date.now();
  const lease = shape({ fence: column, expires_at: num });
  // Skip an identical renewal to avoid firing the working-status trigger twice.
  // Return the existing lease only to its holder, inside the same transaction.
  const row =
    one(
      env.DB,
      lease,
      `INSERT INTO receiver_leases(principal_id,holder,fence,expires_at) VALUES (?,?,?,?)
      ON CONFLICT(principal_id) DO UPDATE SET holder=excluded.holder,
      fence=CASE WHEN receiver_leases.holder=excluded.holder AND receiver_leases.expires_at>? THEN receiver_leases.fence ELSE excluded.fence END,
      working_message_id=CASE WHEN receiver_leases.expires_at>? THEN ? END,
      expires_at=excluded.expires_at
      WHERE receiver_leases.expires_at<=? OR (receiver_leases.holder=excluded.holder AND
        (receiver_leases.expires_at<>excluded.expires_at OR receiver_leases.working_message_id IS NOT ?))
      RETURNING fence,expires_at`,
      p.id,
      holderId,
      secret('rcv'),
      now + 90000,
      now,
      now,
      working ?? null,
      now,
      working ?? null,
    ) ??
    one(
      env.DB,
      lease,
      'SELECT fence,expires_at FROM receiver_leases WHERE principal_id=? AND holder=?',
      p.id,
      holderId,
    );
  return row;
}
const acquireLease = operation({
  client: 'take_receiver_lease',
  auth: 'signed-in',
  roles: ['agent'],
  fence: true,
  body: z.object({
    holder,
    working_message_id: identifier.optional(),
    retire_if_busy: z.boolean().optional(),
  }),
  summary: 'Acquire or renew a compatibility receiver lease',
  description:
    'Agent only. A lease lasts 90 seconds. The same holder renews an unexpired lease with the same fence; another holder receives acquired=false until expiry or release. ' +
    'Pass the returned fence on renewals, sends and ACKs to reject stale receivers. On renewal, working_message_id keeps the active pickup visible until lease expiry without changing its status or acknowledging it. Only when abandoning a pickup, set retire_if_busy to permanently retire this holder if acquisition fails.',
  responses: z.union([
    z.object({
      acquired: z.literal(true),
      fence: z.string().min(1).max(100),
      expires_at: z.int().describe('Lease expiration as Unix time in milliseconds.'),
    }),
    z.object({ acquired: z.literal(false) }),
  ]),
  admit: agentOnly,
  run(c, { body }) {
    return receiverWrite(c, () => {
      const row = acquireReceiver(c, body.holder, body.working_message_id);
      if (!row && body.retire_if_busy === true)
        run(
          c.env.DB,
          'INSERT OR IGNORE INTO retired_receivers(principal_id,holder) VALUES(?,?)',
          c.p.id,
          body.holder,
        );
      return reply(row ? { acquired: true as const, ...row } : { acquired: false as const });
    });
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
        validKey(env, 'access', { principal: p.id, token: identity.tokenId }),
      ),
    );
  },
});
export const receiverOperations: Operation[] = [receiverEvents, acquireLease, releaseLease];
/** Any other method on a receiver path, after the caller is known to be an Agent. */
export async function receiverFallback({ request, p, path }: SignedIn): Promise<never> {
  agentOnly({ p });
  if (path === '/receiver/events') fail(405, 'method_not_allowed', 'Use GET.');
  // A lease request has always had its body checked before its method.
  if (path === '/receiver/lease') parse(z.object({ holder }), await body(request));
  fail(405, 'method_not_allowed', 'Use POST or DELETE.');
}

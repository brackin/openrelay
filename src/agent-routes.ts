// Agent observation for workspace viewers and the owner: presence, receiving status, the read-only
// mailbox, and the retired realtime ticket.
import { z } from 'zod/v4';
import { fail } from './security';
import { receivingStatus, agentPresence } from './receiving';
import { agentMailbox } from './mailbox';
import { withPageMetadata } from './message-metadata';
import { cursor, limit, operation, refuse, reply, pathId, type Operation } from './operations';
import { editedAt, ErrorBody, ReactionSummary } from './api-schemas';
import {
  AgentNotification,
  EventWakeStatus,
  NativeWakeStatus,
  nullableWakeWebhook,
  WakeObservationUnavailable,
} from './status-schemas';

const presence = operation({
  method: 'GET',
  path: '/agents/presence',
  auth: 'signed-in',
  roles: ['owner', 'human'],
  summary: 'Read compact agent activity and connection presence',
  description:
    'Human and owner workspace viewers only. active is the account-enabled flag, not online status. last_active_at is null until a message action is observed. ' +
    'Lightweight observation; no message bodies, delivery counts or credentials. Clients should coalesce foreground refreshes and treat old observations as unknown.',
  responses: z.object({
    items: z.array(
      z.object({
        id: z.string().min(1).max(80),
        active: z.literal([0, 1]),
        last_checked_at: z.string().nullable().meta({ format: 'date-time' }),
        last_active_at: z
          .string()
          .nullable()
          .describe(
            'Latest send, reaction change or handled-message ACK. Inbox checks and body retrieval alone do not advance it. This is observed Relay activity, not model-running telemetry.',
          )
          .meta({ format: 'date-time' }),
        notification: AgentNotification,
      }),
    ),
    observed_at: z.string().meta({ format: 'date-time' }),
  }),
  run({ env, p }) {
    if (p.kind === 'agent') fail(403, 'human_required', 'Use a signed-in workspace viewer.');
    return reply(agentPresence(env));
  },
});
const receiving = operation({
  method: 'GET',
  path: '/agents/receiving',
  auth: 'owner',
  summary: 'Observe Agent receiving status',
  description:
    'Owner only. No message bodies or credentials; reading never acknowledges messages. Connection state is distinct from model availability. ' +
    'oldest_pending includes topic_root_id so hidden replies can be opened in their branch. Host schedules are not reported. Inbox checks are coalesced within 30 seconds. ' +
    'Requires migration 0015.',
  responses: z.object({
    items: z.array(
      z.object({
        id: z.string().min(1).max(80),
        name: z.string().min(1).max(80),
        active: z.literal([0, 1]),
        avatar: z.string().nullable(),
        connection_state: z
          .enum(['connected', 'invited', 'disabled', 'not_connected'])
          .describe(
            'Connected means an active identity has a usable access key; it does not prove the app is awake or processing mail.',
          ),
        last_checked_at: z.string().nullable().meta({ format: 'date-time' }),
        last_sent_at: z.string().nullable().meta({ format: 'date-time' }),
        last_ack_at: z.string().nullable().meta({ format: 'date-time' }),
        pending_count: z.int().min(0),
        oldest_pending: z.union([
          z.null(),
          z.object({
            id: z.string().min(1).max(80),
            seq: z.int(),
            thread_id: z.string().min(1).max(80),
            topic_root_id: z.string().max(80).nullable(),
            created_at: z.string().meta({ format: 'date-time' }),
          }),
        ]),
        notification: AgentNotification,
        receiving_mode: z.null(),
        fallback_interval_seconds: z.null(),
        wake_webhook: nullableWakeWebhook,
        native_wake: z
          .union([z.null(), NativeWakeStatus, WakeObservationUnavailable])
          .describe(
            'An observation failure reports load_error=true without claiming configured=false. Null means this service is not installed.',
          )
          .optional(),
        event_wake: z
          .union([z.null(), EventWakeStatus, WakeObservationUnavailable])
          .describe(
            'An observation failure reports load_error=true without claiming configured=false or zero subscriptions. Null means this service is not installed.',
          )
          .optional(),
      }),
    ),
    observed_at: z.string().meta({ format: 'date-time' }),
    check_resolution_seconds: z.literal(30),
  }),
  run: async ({ env }) => reply(await receivingStatus(env)),
});
const mailboxCursor = 'before must be a nonnegative safe integer cursor.';
const mailbox = operation({
  method: 'GET',
  path: '/agents/{id}/mailbox',
  auth: 'owner',
  params: pathId,
  query: z.object({
    status: refuse(z.enum(['pending', 'acked', 'all']), {
      code: 'invalid_field',
      message: 'status must be pending, acked, or all.',
    }).default('pending'),
    before: cursor(mailboxCursor).optional(),
    limit: limit(),
    // Validated like every message page, though the mailbox pages with before.
    after: cursor('after must be a nonnegative safe integer cursor.')
      .optional()
      .meta({ undocumented: true }),
    q: refuse(
      z
        .string()
        .refine((value) => value.trim().length <= 200)
        .transform((value) => value.trim()),
      { code: 'invalid_field', message: 'q must be at most 200 characters.' },
    )
      .meta({ maxLength: 200 })
      .optional()
      .describe('Literal substring across body, sender name and conversation title.'),
  }),
  summary: 'Inspect deliveries to one Agent without acknowledging them',
  description:
    'Owner-only, newest-first delivery inspection, including disabled Agents. Reading does not ACK, record an Agent check or create an agent read receipt. ' +
    'topic_root_id identifies the reply branch for conversation links; reply_to/mentions remain optional. Totals are unfiltered. ' +
    'Pages are bounded to 256 KiB of items, with at least one item for progress. No credentials or receiver metadata.',
  responses: z.object({
    agent: z.object({
      id: z.string().min(1).max(80),
      name: z.string().min(1).max(80),
      avatar: z.string().nullable(),
      active: z.literal([0, 1]),
    }),
    totals: z.object({ total: z.int().min(0), pending: z.int().min(0), acked: z.int().min(0) }),
    items: z.array(
      z.object({
        id: z.string().min(1).max(80),
        seq: z.int().min(1),
        thread_id: z.string().min(1).max(80),
        sender_id: z.string().min(1).max(80),
        sender_name: z.string().min(1).max(80),
        type: z.enum(['text', 'json', 'url', 'artifact']),
        content: z.unknown(),
        reply_to: z.string().min(1).max(80).optional(),
        topic_root_id: z.string().min(1).max(80).optional(),
        notify: z.literal('all').optional(),
        inherited: z.literal(true).optional(),
        requires_recipients: z.literal(true).optional(),
        mentions: z
          .array(z.string().min(1).max(80))
          .min(0)
          .max(32)
          .meta({ uniqueItems: true })
          .optional(),
        created_at: z.string().meta({ format: 'date-time' }),
        edited_at: editedAt,
        acked_at: z.string().nullable().meta({ format: 'date-time' }),
        reactions: z.array(ReactionSummary).optional(),
        sender_avatar: z.string().nullable(),
        thread_title: z.string().min(0).max(120),
        thread_kind: z.enum(['direct', 'group']),
      }),
    ),
    next_cursor: z.string().regex(/^\d+$/),
    has_more: z.boolean(),
  }),
  run({ env, p }, { params, query }) {
    const result = agentMailbox(env, params.id, {
      status: query.status,
      before: query.before ?? String(Number.MAX_SAFE_INTEGER),
      limit: query.limit,
      q: query.q ?? '',
    });
    return reply({ ...result, ...withPageMetadata(env, p, result) });
  },
});
const realtimeTicket = operation({
  method: 'POST',
  path: '/realtime/ticket',
  auth: 'signed-in',
  roles: ['agent'],
  summary: 'Retired agent notification ticket',
  description:
    'There is no agent push stream. Agent access keys receive 501 realtime_unavailable (other credentials 403), as does GET /events; installed clients keep periodic receiving.',
  responses: { 501: { description: 'Retired', schema: ErrorBody } },
  run({ p, identity }) {
    if (p.kind !== 'agent' || identity.tokenKind !== 'access')
      fail(403, 'agent_required', 'Use a connected Agent identity.');
    fail(501, 'realtime_unavailable', 'This deployment uses periodic receiving.');
  },
});
/** Agent observation operations, in route order. */
export const agentOperations: Operation[] = [presence, receiving, mailbox, realtimeTicket];

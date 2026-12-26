// Agent observation for workspace viewers and the owner: presence, receiving status and the
// read-only mailbox.
import * as z from 'zod/v4';
import { fullSharedChannels } from '../conversations/channels';
import { fail, hash } from '../security';
import { receivingStatus, agentPresence } from '../delivery/receiving';
import { agentMailbox } from './mailbox';
import { withPageMetadata } from '../messages/message-metadata';
import {
  browserIdentity,
  cursor,
  limit,
  operation,
  provideOnce,
  refuse,
  reply,
  pathId,
  type Operation,
} from '../operations';
import { date, pagination, id, Message, nullableDate, nullableId } from '../api-schemas';
import {
  AgentNotification,
  EventStreamStatus,
  EventWakeStatus,
  NativeWakeStatus,
  OAuthClientStatus,
  nullableWakeWebhook,
  WakeObservationUnavailable,
} from '../status-schemas';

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
        id,
        active: z.literal([0, 1]),
        last_checked_at: nullableDate,
        last_active_at: nullableDate.describe(
          'Latest send, reaction change or handled-message ACK. Inbox checks and body retrieval alone do not advance it. This is observed Relay activity, not model-running telemetry.',
        ),
        notification: AgentNotification,
      }),
    ),
    observed_at: date,
  }),
  run({ env, p }) {
    if (p.kind === 'agent') fail(403, 'human_required', 'Use a signed-in workspace viewer.');
    return reply(agentPresence(env));
  },
});
const itemsVersion = z.string().regex(/^[a-f0-9]{64}$/);
const observationFields = {
  full_channels: z.array(z.string()).optional(),
  observed_at: date,
  check_resolution_seconds: z.literal(30),
};
const receivingResponse = z.union([
  z.object({
    items: z.array(
      z.object({
        id,
        name: id,
        active: z.literal([0, 1]),
        revision: z.int().nonnegative(),
        archived_at: nullableDate.optional(),
        avatar: z.string().nullable(),
        connection_state: z
          .enum(['connected', 'invited', 'disabled', 'not_connected'])
          .describe(
            'Connected means an active identity has a usable access key; it does not prove the app is awake or processing mail.',
          ),
        last_checked_at: nullableDate,
        last_context_at: nullableDate,
        last_sent_at: nullableDate,
        last_ack_at: nullableDate,
        pending_count: z.int().min(0),
        oldest_pending: z.union([
          z.null(),
          z.object({
            id,
            seq: z.int(),
            thread_id: id,
            topic_root_id: nullableId,
            created_at: date,
          }),
        ]),
        notification: AgentNotification,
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
        event_stream: z
          .union([z.null(), EventStreamStatus])
          .describe(
            'Live outbound SSE wake stream connections for this agent on GET /api/v1/receiver/events. Null when the stream service is unavailable.',
          )
          .optional(),
        oauth_client: z
          .union([z.null(), OAuthClientStatus])
          .describe(
            'Latest active MCP OAuth client for this agent, including whether its callback host is local loopback.',
          )
          .optional(),
      }),
    ),
    ...observationFields,
    items_version: itemsVersion.optional(),
  }),
  z.object({ ...observationFields, items_version: itemsVersion, unchanged: z.literal(true) }),
]);
const receiving = operation({
  method: 'GET',
  path: '/agents/receiving',
  auth: 'owner',
  identity: browserIdentity.identity,
  query: browserIdentity.query.extend({
    known_items: refuse(
      z.union([z.literal('full'), itemsVersion]),
      { code: 'invalid_field', message: 'Use full or the previous items_version.' },
      provideOnce('known_items'),
    )
      .optional()
      .describe(
        'Use full to request an items_version for a nonempty list, then send that value to omit identical items. A match returns unchanged=true and a fresh observation time.',
      ),
  }),
  summary: 'Observe Agent receiving status',
  description:
    'Owner only. No message bodies or credentials; reading never acknowledges messages. Connection state is distinct from model availability. ' +
    'oldest_pending includes topic_root_id so hidden replies can be opened in their branch. Host schedules are not reported. Inbox checks are coalesced within 30 seconds. ' +
    'Requires migration 0015.',
  responses: receivingResponse,
  async run({ env, p, identity }, { query }) {
    const { items, ...timing } = await receivingStatus(env);
    const full = fullSharedChannels(env);
    const observation = { ...timing, ...(full.length ? { full_channels: full } : {}) };
    // Include live wake and stream observations, even when there were no database writes.
    const items_version =
      query.known_items !== undefined && items.length > 0
        ? hash(JSON.stringify([p.id, identity.tokenId, items]))
        : undefined;
    return reply(
      items_version !== undefined && items_version === query.known_items
        ? { unchanged: true, items_version, ...observation }
        : { items, items_version, ...observation },
    );
  },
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
      id,
      name: id,
      avatar: z.string().nullable(),
      active: z.literal([0, 1]),
    }),
    totals: z.object({ total: z.int().min(0), pending: z.int().min(0), acked: z.int().min(0) }),
    items: z.array(
      // The mailbox always includes the sender's name and delivery status.
      z.object({
        ...Message.shape,
        sender_name: id,
        notify: z.literal('all').optional(),
        inherited: z.literal(true).optional(),
        requires_recipients: z.literal(true).optional(),
        acked_at: nullableDate,
        sender_avatar: z.string().nullable(),
        thread_title: z.string().min(0).max(120),
        thread_kind: z.enum(['direct', 'group']),
      }),
    ),
    ...pagination,
  }),
  run({ env, p }, { params, query }) {
    const result = agentMailbox(env, params.id, {
      viewer: p.id,
      status: query.status,
      before: query.before ?? String(Number.MAX_SAFE_INTEGER),
      limit: query.limit,
      q: query.q ?? '',
    });
    return reply({ ...result, ...withPageMetadata(env, p, result) });
  },
});
/** Agent observation operations, in route order. */
export const agentOperations: Operation[] = [presence, receiving, mailbox];

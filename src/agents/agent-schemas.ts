// Presence, receiving and mailbox response shapes. The Settings UI imports their types only.
import * as z from 'zod/v4';
import {
  date,
  pagination,
  id,
  Message,
  nullableDate,
  nullableId,
  threadKind,
} from '../api-schemas';
import {
  AgentNotification,
  EventStreamStatus,
  EventWakeStatus,
  NativeWakeStatus,
  OAuthClientStatus,
  nullableWakeWebhook,
  WakeObservationUnavailable,
} from '../status-schemas';

export const AgentPresence = z.object({
  items: z.array(
    z.object({
      id,
      active: z.literal([0, 1]),
      last_checked_at: nullableDate,
      last_active_at: nullableDate.describe(
        'Latest send, reaction change or handled-message ACK. Inbox checks and body retrieval alone do not advance it. This is observed Relay activity, not model-running telemetry.',
      ),
      receiving: z
        .enum(['manual', 'configured', 'attention'])
        .optional()
        .describe(
          'Owner only, for connected agents. Relay sees no automatic notification path, a configured path, or a delivery problem. Omitted when unknown. Host schedules and replies are independent.',
        ),
      notification: AgentNotification,
    }),
  ),
  observed_at: date,
});

export const itemsVersion = z.string().regex(/^[a-f0-9]{64}$/);
const observationFields = {
  full_channels: z.array(z.string()).optional(),
  observed_at: date,
  check_resolution_seconds: z.literal(30),
};
export const receivingResponse = z.union([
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

/** The saved states. An unused invitation past its date reads as expired. */
export const savedPairingStates = ['invited', 'pending', 'approved', 'rejected'] as const;
export const PairingStatus = z.object({
  principal_id: id,
  status: z.enum([...savedPairingStates, 'expired']),
});

export const AgentMailbox = z.object({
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
      acked_at: nullableDate,
      sender_avatar: z.string().nullable(),
      thread_title: z.string().min(0).max(120),
      thread_kind: threadKind,
    }),
  ),
  ...pagination,
});

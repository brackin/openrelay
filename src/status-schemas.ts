// Inbox, notifications, agent connections, coordination and client releases.
import { WEBHOOK_PROVIDERS, WEBHOOK_STATES } from '../scripts/shared/routes.mjs';
import * as z from 'zod/v4';
import {
  date,
  nullableDate,
  nullableId,
  id,
  positiveInteger,
  nonnegativeInteger,
  participant,
  threadKind,
  conversationLabel,
  pagination,
  Principal,
  Message,
  ReactionUpdates,
  component,
} from './api-schemas';
import { TaskUpdates } from './tasks/task-schemas';

export const BrowserUnreadConversation = component('BrowserUnreadConversation', {
  thread_id: id,
  unread_count: z.int().min(1),
  first_unread_message_id: id,
  first_unread_topic_id: id,
  first_unread_seq: z.int().min(1),
  latest_unread_seq: z.int().min(1),
});
export const BrowserUnread = z.object({
  conversations: z.array(BrowserUnreadConversation),
  unread_message_ids: z.array(id).optional(),
});
export const BrowserWorkingThread = component('BrowserWorkingThread', {
  thread_id: id,
  agents: z
    .array(
      z.object({
        principal_id: id,
        name: id,
        avatar: z
          .string()
          .nullable()
          .describe('preset:NAME or an image data URL, as the agent roster has it.'),
        since: date.describe(
          'When this agent last picked up a message that asks it for something here.',
        ),
        topic_root_id: nullableId.describe(
          'The reply thread of that pickup, or null for the conversation itself.',
        ),
        expires_at: date.describe(
          'Stop showing the agent at this server time unless a newer status or native turn renewal extends it.',
        ),
        status: z
          .string()
          .max(80)
          .nullable()
          .describe(
            'What the agent said it is doing (set_working_status) since that pickup, or null to show "Working…".',
          ),
        status_at: nullableDate
          .optional()
          .describe(
            'When a conversation-scoped working status was set after pickup; replies earlier than this do not end the entry.',
          ),
      }),
    )
    .min(1)
    .describe('Working agents, longest working first.'),
});
export const BrowserWorking = z.object({
  threads: z.array(BrowserWorkingThread),
  server_time: date.describe('The server clock when this was read.'),
});
/** A notification sequence: canonical decimal text, exact beyond JavaScript's safe integers. */
export const sequence = z
  .string()
  .max(19)
  .regex(/^(0|[1-9]\d{0,18})$/)
  .describe(
    'Canonical nonnegative decimal sequence, at most 9223372036854775807. Keep as a string to preserve exact SQLite ordering.',
  );
export const BrowserNotification = component('BrowserNotification', {
  id,
  seq: sequence,
  thread_id: id,
  topic_root_id: nullableId,
  created_at: date,
  preview: z
    .string()
    .max(240)
    .describe('Plain-text whitespace-normalized preview, bounded to 240 Unicode code points.'),
  sender: participant,
  conversation: conversationLabel,
  read_at: nullableDate,
});
export const BrowserNotificationPage = z.object({
  items: z.array(BrowserNotification),
  unread_count: z.int().min(0),
  latest_seq: sequence,
  next_cursor: sequence,
  has_more: z.boolean(),
});
export const AgentNotification = z
  .object({
    state: z.enum(['unsupported', 'disabled']),
    connections: z.null(),
    last_heartbeat_at: z.null(),
  })
  .describe(
    'There is no agent push stream: unsupported for enabled Agents, disabled otherwise. Retained for installed clients.',
  )
  .meta({ id: 'AgentNotification' });
export const WakeWebhookStatus = component('WakeWebhookStatus', {
  provider: z.enum(WEBHOOK_PROVIDERS),
  state: z.enum(WEBHOOK_STATES),
  attempts: z.int().min(0),
  last_attempt_at: nullableDate,
  last_accepted_at: nullableDate,
  next_attempt_at: nullableDate,
  last_http_status: z.int().nullable(),
});
export const nullableWakeWebhook = z.union([z.null(), z.object(WakeWebhookStatus.shape)]);
export const WakeConfiguration = component('WakeConfiguration', {
  supported: z.boolean(),
  configured: z.boolean(),
  source: z.literal(['private', null]),
  wake_webhook: nullableWakeWebhook,
  verification: z.null().describe('Always null; retained for installed clients.'),
});
export const AgentInstructions = component('AgentInstructions', {
  version: z.int().min(0),
  instructions: z.string().max(1200),
  voice: z
    .string()
    .max(400)
    .optional()
    .describe('How this agent speaks and what it values. Omitted when cleared.'),
});
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const cliVersion = z.string().min(1).max(100);
export const CoordinationVersion = component('CoordinationVersion', {
  agent_instructions: AgentInstructions.optional().describe(
    'Replace the role and voice at every check. Missing or empty fields clear that part of the guidance.',
  ),
  agent_version: z
    .int()
    .min(1)
    .optional()
    .describe('Agent guidance revision on metadata-only reads.'),
  version: positiveInteger,
  sha256,
  updated_at: date,
  release: z.object({
    latest_cli_version: cliVersion,
    server_revision: sha256.optional().describe('Runtime content revision for packaged servers.'),
    mcp_version: cliVersion.describe(
      'Current MCP server version. Refresh cached tool metadata on a change when supported.',
    ),
    guide_path: z.string().min(1).max(200),
    capabilities: z.array(id),
  }),
});
export const CoordinationChanges = component('CoordinationChanges', {
  ...CoordinationVersion.shape,
  since: positiveInteger,
  changed_sections: z
    .array(z.object({ heading: z.string(), text: z.string() }))
    .describe(
      'Sections (## headings; heading "" is the text before the first) that are new or changed since `since`, with their whole current text.',
    ),
  removed_sections: z.array(z.string()).describe('Headings of sections no longer present.'),
});
export const CoordinationPolicy = component('CoordinationPolicy', {
  ...CoordinationVersion.shape,
  instructions: z.string().min(1),
  hash: sha256,
});
export const CoordinationPublication = component('CoordinationPublication', {
  ...CoordinationPolicy.shape,
  created: z.boolean(),
});
const ClientDownload = z.object({
  path: z
    .string()
    .regex(/^\/[A-Za-z0-9._-]+$/)
    .describe('Download path on this instance.'),
  sha256: sha256.describe('SHA-256 of the exact bytes served at path.'),
  bytes: z.int().min(1),
});
export const ClientSelfUpdate = component('ClientSelfUpdate', {
  allowed: z.boolean().describe('Whether the owner lets agents run openrelay update on their own.'),
  updated_at: nullableDate.describe(
    'When the owner last changed it; null while the default applies.',
  ),
});
export const ClientRelease = component('ClientRelease', {
  name: z.string().min(1).describe('The CLI distribution, normally openrelay.'),
  version: cliVersion.describe('The CLI version this instance serves.'),
  minimum_version: cliVersion.describe(
    'The oldest CLI that offers no command this server has removed.',
  ),
  command: z.literal('openrelay update'),
  guide_path: z.string().min(1).max(200),
  artifacts: z.object({
    standalone: ClientDownload,
    package: ClientDownload,
    source: ClientDownload,
  }),
  notes: z
    .array(z.object({ version: cliVersion, changes: z.array(z.string().min(1).max(300)) }))
    .describe('Agent-facing changes per release, newest first.'),
  self_update: ClientSelfUpdate,
});
const wakeLimits = {
  cooldown_seconds: nonnegativeInteger.optional(),
  max_attempts_per_hour: nonnegativeInteger.optional(),
  accepted_means: z.string().min(1).optional(),
};
export const NativeWakeStatus = component('NativeWakeStatus', {
  revision: z.string().optional(),
  supported: z.boolean(),
  configured: z.boolean(),
  available_providers: z.array(z.enum(WEBHOOK_PROVIDERS)),
  provider: z.literal([...WEBHOOK_PROVIDERS, null]),
  automatic_wake: z.boolean(),
  state: z.enum([
    'unsupported',
    'disabled',
    'waiting_for_connection',
    'idle',
    'ready',
    'queued',
    'sending',
    'retrying',
    'rate_limited',
    'accepted',
    'failed',
    'invalid',
  ]),
  pending_wake_count: nonnegativeInteger.optional(),
  attempts: nonnegativeInteger.optional(),
  last_attempt_at: nullableDate.optional(),
  last_accepted_at: nullableDate.optional(),
  next_attempt_at: nullableDate.optional(),
  last_http_status: z.int().nullish(),
  ...wakeLimits,
  stalled: z.boolean().optional(),
  manual_retry_available: z.boolean().optional(),
});
export const WakeObservationUnavailable = component('WakeObservationUnavailable', {
  supported: z.literal(true),
  load_error: z.literal(true),
  state: z.literal('unavailable'),
});
export const EventStreamStatus = component('EventStreamStatus', {
  supported: z.boolean(),
  connected: z.boolean(),
  connections: nonnegativeInteger,
});
export const OAuthClientStatus = component('OAuthClientStatus', {
  name: z.string(),
  redirect_host: z.string(),
  is_loopback: z.boolean(),
});
export const EventWakeStatus = component('EventWakeStatus', {
  supported: z.boolean(),
  configured: z.boolean(),
  active_subscriptions: nonnegativeInteger,
  automatic_wake: z.boolean(),
  pending_count: nonnegativeInteger,
  subscriptions: z.array(
    z.object({
      id,
      state: z.enum([
        'idle',
        'queued',
        'sending',
        'retrying',
        'accepted',
        'failed',
        'rate_limited',
        'expired',
        'revoked',
      ]),
      active: z.boolean(),
      expires_at: date,
      pending_count: nonnegativeInteger,
      last_attempt_at: nullableDate,
      last_accepted_at: nullableDate,
      last_http_status: z.int().nullable(),
      next_attempt_at: nullableDate,
      stalled: z.boolean(),
      attempts: nonnegativeInteger,
    }),
  ),
  ...wakeLimits,
});
export const InboxPage = component('InboxPage', {
  claims: z.literal(true).optional(),
  context: z
    .object({
      principal: Principal,
      coordination: z.union([CoordinationPolicy, CoordinationChanges, CoordinationVersion]),
      channels: z.array(z.object({ id, title: z.string(), kind: threadKind })).optional(),
      peers: z
        .array(
          z.object({
            id,
            name: z.string(),
            kind: z.literal('agent'),
            description: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  items: z.array(Message),
  ...pagination,
  reaction_updates: ReactionUpdates,
  task_updates: TaskUpdates.optional(),
});

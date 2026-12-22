// Response schemas of the published API contract: the OpenAPI components that operations reference.
import { z } from 'zod/v4';

export const id = z.string().min(1).max(80);
export const Ok = z.object({ ok: z.literal(true) });
export const date = z.string().meta({ format: 'date-time' });
const nullableDate = z.string().nullable().meta({ format: 'date-time' });
const principalKind = z.enum(['owner', 'human', 'agent']);
const participant = z.object({ id, name: id, kind: principalKind });
const nullableId = z.string().max(80).nullable();
// Explicit upper bounds are published by OpenAPI. Keep unbounded fields distinct.
const nonnegativeInteger = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveInteger = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const threadKind = z.enum(['group', 'direct']);
const decimal = z.string().regex(/^\d+$/);
/** When the sender last edited a text message; absent on a message that reads as sent. */
export const editedAt = date
  .optional()
  .describe(
    'Present only once the sender has edited this text message: when its content last changed. Absent on a message that reads as sent.',
  );
export const Principal = z
  .object({
    id,
    name: id,
    kind: principalKind,
    description: z.string().min(0).max(500).optional(),
    active: z.literal([0, 1]),
    created_at: date,
  })
  .meta({ id: 'Principal' });
export const PrincipalResponse = z.object({ principal: Principal });
export const ReactionSummary = z
  .object({
    emoji: z.string().min(1).max(64),
    count: z.int().min(1),
    reacted: z.boolean().describe('Whether the authenticated caller added this emoji.'),
  })
  .meta({ id: 'ReactionSummary' });
export const Message = z
  .object({
    id,
    seq: z.int().min(1),
    thread_id: id,
    sender_id: id,
    sender_name: z
      .string()
      .nullable()
      .describe('Current sender name on compact reads; resolved only for returned messages.')
      .optional(),
    type: z.enum(['text', 'json', 'url', 'artifact']),
    content: z.unknown(),
    reply_to: id.optional(),
    topic_root_id: id.optional(),
    mentions: z.array(id).min(0).max(32).meta({ uniqueItems: true }).optional(),
    notify: z
      .literal('all')
      .optional()
      .describe('A broadcast with named mentions, including when they covered the whole group.'),
    inherited: z
      .literal(true)
      .optional()
      .describe('The named recipients came from the parent audience.'),
    requires_recipients: z
      .literal(true)
      .optional()
      .describe('Choose explicit recipients before replying.'),
    created_at: date,
    edited_at: editedAt,
    acked_at: nullableDate.optional(),
    reactions: z.array(ReactionSummary).optional(),
  })
  .meta({ id: 'Message' });
export const Thread = z
  .object({
    id,
    kind: threadKind.optional(),
    participants: z.array(participant).optional(),
    title: z.string().min(1).max(120),
    created_by: id,
    created_at: date,
    cursor: z.union([z.int().min(1), z.string().regex(/^activity:[0-9]+:[0-9]+$/)]).optional(),
    message_count: z.int().min(0).optional(),
    last_message_seq: z.int().nullable().optional(),
    last_message: z
      .union([
        z.null(),
        z.object({
          type: z.enum(['text', 'json', 'url', 'artifact']),
          content: z.unknown(),
          sender_id: id,
          created_at: date,
        }),
      ])
      .optional(),
    members: z.array(Principal).optional(),
  })
  .meta({ id: 'Thread' });
export const Receipt = z
  .object({ recipient_id: id, acked_at: nullableDate })
  .meta({ id: 'Receipt' });
export const AgentReadReceipt = z
  .object({ principal_id: id, name: id, read_at: date })
  .meta({ id: 'AgentReadReceipt' });
export const PeerRead = z
  .object({
    principal_id: id,
    name: id,
    last_read_seq: positiveInteger,
    last_read_at: date,
  })
  .meta({ id: 'PeerRead' });
const peerReads = z
  .array(PeerRead)
  .describe(
    'Other agents furthest retrieval here: the newest message sequence each has read and when, newest first (up to 20). Compare with an item seq to see whether peers have seen it before you answer. Agents only.',
  );
export const DeliveryReadReceipt = z
  .object({
    recipient_id: id,
    name: id,
    kind: principalKind,
    read_at: nullableDate,
    acked_at: nullableDate,
  })
  .meta({ id: 'DeliveryReadReceipt' });
export const MessageReceipts = z
  .object({
    message_id: id,
    readers: z.array(AgentReadReceipt),
    recipients: z.array(DeliveryReadReceipt),
  })
  .meta({ id: 'MessageReceipts' });
export const Reactor = z
  .object({ principal_id: id, name: id, kind: principalKind })
  .meta({ id: 'Reactor' });
export const Reaction = z
  .object({
    emoji: z.string().min(1).max(64),
    count: z.int().min(1),
    reacted: z.boolean(),
    reactors: z.array(Reactor),
  })
  .meta({ id: 'Reaction' });
export const MessageReactions = z
  .object({ message_id: id, reactions: z.array(Reaction) })
  .meta({ id: 'MessageReactions' });
export const ReactionEvent = z
  .object({
    seq: decimal,
    message_id: id,
    thread_id: id,
    emoji: z.string().min(1).max(64),
    action: z.enum(['added', 'removed']),
    actor: Reactor,
    created_at: date,
  })
  .meta({ id: 'ReactionEvent' });
const pagination = { next_cursor: decimal, has_more: z.boolean() };
export const ReactionUpdates = z
  .object({ items: z.array(ReactionEvent), ...pagination })
  .meta({ id: 'ReactionUpdates' });
const taskRevision = z
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
const taskAssignment = {
  requested_to: nullableId,
  available_to_agents: z
    .boolean()
    .describe(
      'Explicit opt-in to any-agent claiming; false by default on creation. Requires requested_to:null. A conversation task stays within current members; a standalone task is shared with all active workspace agents. The first successful accept owns it.',
    ),
  due_at: z
    .string()
    .nullable()
    .describe(
      'Optional complete-by deadline. Inputs must include Z or a UTC offset; stored as UTC. A deadline is not actual completed_at and does not schedule a reminder.',
    )
    .meta({ format: 'date-time' }),
  due_timezone: z
    .string()
    .max(100)
    .nullable()
    .describe(
      'Optional valid IANA time zone for displaying the deadline. Requires a due_at value.',
    ),
  requester_id: id,
  accepted_by: nullableId,
};

const taskTitle = z.string().min(1).max(160);
const taskStatus = z.enum(['open', 'accepted', 'blocked', 'done']);
// The updates feed contains only active tasks and shares the detail fields' bounds.
export const TaskUpdates = z
  .object({
    items: z.array(
      z.object({
        id,
        title: taskTitle,
        status: taskStatus.exclude(['done']),
        available_to_agents: taskAssignment.available_to_agents,
        requested_to: taskAssignment.requested_to,
        accepted_by: taskAssignment.accepted_by,
        blocked_on: nullableId,
        due_at: taskAssignment.due_at,
        revision: taskRevision,
      }),
    ),
    has_more: z.boolean(),
  })
  .meta({ id: 'TaskUpdates' });
export const ErrorBody = z
  .object({
    error: z.object({
      code: z.string().min(1),
      message: z.string().min(1),
      request_id: z.string().min(1),
    }),
  })
  .meta({ id: 'Error' });
export const Token = z
  .object({
    id,
    token: z
      .string()
      .min(1)
      .max(256)
      .describe(
        'One-time returned access key. Save it securely; list endpoints never return this value.',
      ),
    expires_at: nullableDate.optional(),
  })
  .meta({ id: 'Token' });
export const MessagePage = z
  .object({ items: z.array(Message), ...pagination })
  .meta({ id: 'MessagePage' });
export const CompactThread = z
  .object({ id, title: z.string().min(1).max(120), kind: threadKind })
  .meta({ id: 'CompactThread' });
export const ThreadPage = z
  .object({
    items: z.array(Message),
    ...pagination,
    thread: z.union([Thread, CompactThread]),
    peer_reads: peerReads,
  })
  .meta({ id: 'ThreadPage' });
export const Task = z
  .object({
    id,
    title: taskTitle,
    description: z.string().min(0).max(12000),
    ...taskAssignment,
    accepted_at: nullableDate,
    status: taskStatus,
    archived: z.boolean(),
    thread_id: nullableId,
    source_message_id: nullableId,
    result: z.string().min(0).max(12000),
    blocked_reason: z.string().min(0).max(4000),
    blocked_on: nullableId,
    revision: taskRevision,
    completed_at: nullableDate,
    created_at: date,
    updated_at: date,
    updated_by: id,
    overdue: z.boolean(),
    permissions: z.object({
      read: z.boolean(),
      manage: z.boolean(),
      progress: z.boolean(),
      accept: z.boolean(),
    }),
    conversation: z.union([
      z.null(),
      z.object({ id, title: z.string().min(1).max(120), kind: threadKind }),
    ]),
    context_unavailable: z.object({ conversation: z.boolean() }),
  })
  .meta({ id: 'Task' });
export const TaskReceipt = z
  .strictObject({
    id,
    title: Task.shape.title,
    ...taskAssignment,
    status: Task.shape.status,
    archived: Task.shape.archived,
    thread_id: Task.shape.thread_id,
    source_message_id: Task.shape.source_message_id,
    blocked_on: Task.shape.blocked_on,
    revision: Task.shape.revision,
    updated_at: Task.shape.updated_at,
    overdue: Task.shape.overdue,
    permissions: Task.shape.permissions,
    context_unavailable: Task.shape.context_unavailable,
  })
  .meta({ id: 'TaskReceipt' });
export const TaskMutation = z
  .object({
    task: z.xor([Task, TaskReceipt]),
    changed: z.boolean(),
    replayed: z.boolean(),
    message: Message.optional(),
  })
  .meta({ id: 'TaskMutation' });
// Lists omit full prose. Keep historical detail fields out of strict mutation receipts.
const taskExcerpt = z.string().min(0).max(240);
export const TaskSummary = z
  .object({
    ...TaskReceipt.shape,
    accepted_at: nullableDate,
    completed_at: nullableDate,
    created_at: date,
    updated_by: id,
    conversation: Task.shape.conversation,
    description_excerpt: taskExcerpt,
    result_excerpt: taskExcerpt,
    blocked_reason_excerpt: taskExcerpt,
  })
  .meta({ id: 'TaskSummary' });
export const TaskCompact = z
  .strictObject({
    ...TaskReceipt.shape,
    description_excerpt: taskExcerpt.optional(),
    result_excerpt: taskExcerpt.optional(),
    blocked_reason_excerpt: taskExcerpt.optional(),
  })
  .meta({ id: 'TaskCompact' });
export const TaskPage = z
  .object({
    items: z.array(z.xor([TaskSummary, TaskCompact])),
    next_cursor: decimal.describe(
      'Numeric-string continuation cursor returned by this endpoint; keep the same filters.',
    ),
    has_more: z.boolean(),
  })
  .meta({ id: 'TaskPage' });
export const TaskHistoryEntry = z
  .object({
    revision: taskRevision,
    action: z.string().min(1).max(40),
    actor_id: id,
    created_at: date,
  })
  .meta({ id: 'TaskHistoryEntry' });
export const BrowserUnreadConversation = z
  .object({
    thread_id: id,
    unread_count: z.int().min(1),
    first_unread_message_id: id,
    first_unread_topic_id: id,
    first_unread_seq: z.int().min(1),
    latest_unread_seq: z.int().min(1),
  })
  .meta({ id: 'BrowserUnreadConversation' });
export const BrowserWorkingThread = z
  .object({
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
          topic_root_id: z
            .string()
            .max(80)
            .nullable()
            .describe('The reply thread of that pickup, or null for the conversation itself.'),
          expires_at: date.describe(
            'since plus 180 seconds: stop showing the agent as working then.',
          ),
          status: z
            .string()
            .max(80)
            .nullable()
            .describe(
              'What the agent said it is doing (set_working_status) since that pickup, or null to show "Working…".',
            ),
        }),
      )
      .min(1)
      .describe('Working agents, longest working first.'),
  })
  .meta({ id: 'BrowserWorkingThread' });
/** A notification sequence: canonical decimal text, exact beyond JavaScript's safe integers. */
export const sequence = z
  .string()
  .max(19)
  .regex(/^(0|[1-9]\d{0,18})$/)
  .describe(
    'Canonical nonnegative decimal sequence, at most 9223372036854775807. Keep as a string to preserve exact SQLite ordering.',
  );
export const BrowserNotification = z
  .object({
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
    conversation: z.object({ title: z.string().min(0).max(120), kind: threadKind }),
    read_at: nullableDate,
  })
  .meta({ id: 'BrowserNotification' });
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
export const WakeWebhookStatus = z
  .object({
    provider: z.enum(['grokbot', 'claude']),
    state: z.enum([
      'ready',
      'queued',
      'sending',
      'retrying',
      'accepted',
      'idle',
      'failed',
      'invalid',
      'unsupported',
      'disabled',
      'unknown',
    ]),
    attempts: z.int().min(0),
    last_attempt_at: nullableDate,
    last_accepted_at: nullableDate,
    next_attempt_at: nullableDate,
    last_http_status: z.int().nullable(),
  })
  .meta({ id: 'WakeWebhookStatus' });
export const nullableWakeWebhook = z.union([z.null(), z.object(WakeWebhookStatus.shape)]);
export const WakeConfiguration = z
  .object({
    supported: z.boolean(),
    configured: z.boolean(),
    source: z.literal(['private', null]),
    wake_webhook: nullableWakeWebhook,
    verification: z.null().describe('Always null; retained for installed clients.'),
  })
  .meta({ id: 'WakeConfiguration' });
export const OverviewMessage = z
  .object({
    ...Message.shape,
    thread_title: z.string().min(1).max(120),
    recipients: z.array(
      z.object({ recipient_id: id, kind: principalKind, acked_at: nullableDate }),
    ),
  })
  .meta({ id: 'OverviewMessage' });
export const OwnerQuestion = z
  .object({
    question: z.string().min(1).max(200).describe('What the owner is asked to decide or answer.'),
    asked_by: id.describe('Who asked; asking again replaces the question and the asker.'),
    asked_by_name: id,
    asked_at: date,
  })
  .describe(
    'Present only while a question waits on the owner: the topic shows in their "Waiting on you" list until they or whoever asked resolve it, or the thread is closed.',
  )
  .meta({ id: 'OwnerQuestion' });
export const OwnerQuestionState = z
  .object({
    topic_root_id: id.describe('The topic the question is about: a reply resolves to its root.'),
    thread_id: id,
    owner_question: OwnerQuestion.nullable().describe('The open question, or null when none is.'),
  })
  .meta({ id: 'OwnerQuestionState' });
export const OwnerQuestionItem = OwnerQuestion.extend({
  topic_root_id: id,
  thread_id: id,
  excerpt: z
    .string()
    .max(240)
    .describe('Plain-text preview of the topic’s root message, at most 240 code points.'),
  conversation: z.object({ title: z.string().min(0).max(120), kind: threadKind }),
})
  .describe('A question waiting on the owner, with where it was asked.')
  .meta({ id: 'OwnerQuestionItem' });
const topicState = {
  closed_at: date
    .optional()
    .describe(
      'Present only while the owner has this thread closed as complete: when it was closed. A closed thread refuses replies with 409 thread_closed.',
    ),
  owner_question: OwnerQuestion.optional(),
};

export const TopicCatchUp = z
  .object({
    topic: z.object({
      id,
      thread_id: id,
      seq: positiveInteger,
      preview: z.string().min(0).max(240),
      sender_id: id,
      sender_name: id,
      created_at: date,
      edited_at: editedAt,
      ...topicState,
    }),
    items: z.array(
      z.object({
        ...Message.shape,
        sender_name: id,
      }),
    ),
    ...pagination,
    snapshot_seq: nonnegativeInteger,
    my_last_reply_seq: z.int().min(0).nullable(),
  })
  .meta({ id: 'TopicCatchUp' });
const replyParticipantIds = z
  .array(id)
  .max(3)
  .describe(
    'Up to three distinct reply authors in first-reply order, including nested replies. The root author is included only if they replied. IDs remain visible for historical disabled authors.',
  )
  .meta({ uniqueItems: true });
const topicUnreadCount = nonnegativeInteger.describe(
  'Human viewers: exact messages not saved as seen through /browser/read, including the root. Agents: messages newer than their topic context marker. Excludes own messages; neither count changes delivery ACKs.',
);

export const Topic = z
  .object({
    ...Message.shape,
    reply_count: nonnegativeInteger,
    reply_participant_ids: replyParticipantIds.optional(),
    last_activity: date,
    last_seq: positiveInteger,
    following: z.boolean(),
    read_seq: nonnegativeInteger,
    unread_count: topicUnreadCount,
    ...topicState,
  })
  .meta({ id: 'Topic' });
export const TopicPage = z
  .object({ items: z.array(Topic), ...pagination })
  .meta({ id: 'TopicPage' });
export const TopicStatus = z
  .object({
    id,
    reply_count: nonnegativeInteger,
    reply_participant_ids: replyParticipantIds,
    last_seq: positiveInteger,
    last_activity: date,
    unread_count: topicUnreadCount,
    ...topicState,
  })
  .meta({ id: 'TopicStatus' });
export const TopicBranch = z
  .object({
    root: Message,
    thread_id: id,
    items: z.array(Message),
    ...pagination,
    followers: z.array(participant).optional(),
    following: z.boolean(),
    last_seq: positiveInteger,
    read_seq: nonnegativeInteger,
    peer_reads: peerReads,
    ...topicState,
  })
  .meta({ id: 'TopicBranch' });
export const AgentInstructions = z
  .object({
    version: z.int().min(0),
    instructions: z.string().max(1200),
    voice: z
      .string()
      .max(400)
      .optional()
      .describe('How this agent speaks and what it values. Omitted when cleared.'),
  })
  .meta({ id: 'AgentInstructions' });
export const CoordinationVersion = z
  .object({
    agent_instructions: AgentInstructions.optional().describe(
      'Replace the role and voice at every check. Missing or empty fields clear that part of the guidance.',
    ),
    agent_version: z
      .int()
      .min(1)
      .optional()
      .describe('Agent guidance revision on metadata-only reads.'),
    version: positiveInteger,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    updated_at: date,
    release: z.object({
      latest_cli_version: z.string().min(1).max(100),
      mcp_version: z
        .string()
        .min(1)
        .max(100)
        .describe(
          'Current MCP server version. Refresh cached tool metadata on a change when supported.',
        ),
      guide_path: z.string().min(1).max(200),
      capabilities: z.array(id),
      retired_surfaces: z
        .array(id)
        .describe('Retired Relay features. Older skill or policy text may still refer to them.'),
    }),
  })
  .meta({ id: 'CoordinationVersion' });
export const CoordinationChanges = z
  .object({
    ...CoordinationVersion.shape,
    since: positiveInteger,
    changed_sections: z
      .array(z.object({ heading: z.string(), text: z.string() }))
      .describe(
        'Sections (## headings; heading "" is the text before the first) that are new or changed since `since`, with their whole current text.',
      ),
    removed_sections: z.array(z.string()).describe('Headings of sections no longer present.'),
  })
  .meta({ id: 'CoordinationChanges' });
export const CoordinationPolicy = z
  .object({
    ...CoordinationVersion.shape,
    instructions: z.string().min(1),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .meta({ id: 'CoordinationPolicy' });
export const InboxPage = z
  .object({
    context: z
      .object({
        principal: Principal,
        coordination: z.union([CoordinationPolicy, CoordinationChanges, CoordinationVersion]),
      })
      .optional(),
    items: z.array(Message),
    ...pagination,
    reaction_updates: ReactionUpdates,
    task_updates: TaskUpdates.optional(),
  })
  .meta({ id: 'InboxPage' });
export const CoordinationPublication = z
  .object({
    ...CoordinationPolicy.shape,
    created: z.boolean(),
  })
  .meta({ id: 'CoordinationPublication' });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const cliVersion = z.string().min(1).max(100);
const ClientDownload = z.object({
  path: z
    .string()
    .regex(/^\/[A-Za-z0-9._-]+$/)
    .describe('Download path on this instance.'),
  sha256: sha256.describe('SHA-256 of the exact bytes served at path.'),
  bytes: z.int().min(1),
});
export const ClientSelfUpdate = z
  .object({
    allowed: z
      .boolean()
      .describe('Whether the owner lets agents run openrelay update on their own.'),
    updated_at: nullableDate.describe(
      'When the owner last changed it; null while the default applies.',
    ),
  })
  .meta({ id: 'ClientSelfUpdate' });
export const ClientRelease = z
  .object({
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
      previousPackage: ClientDownload.optional(),
      previousSource: ClientDownload.optional(),
      legacyPackage: ClientDownload.optional(),
      legacySource: ClientDownload.optional(),
      relay: ClientDownload.optional(),
      relaySource: ClientDownload.optional(),
      source: ClientDownload,
    }),
    notes: z
      .array(z.object({ version: cliVersion, changes: z.array(z.string().min(1).max(300)) }))
      .describe('Agent-facing changes per release, newest first.'),
    self_update: ClientSelfUpdate,
  })
  .meta({ id: 'ClientRelease' });
const wakeLimits = {
  cooldown_seconds: nonnegativeInteger.optional(),
  max_attempts_per_hour: nonnegativeInteger.optional(),
  accepted_means: z.string().min(1).optional(),
};
export const NativeWakeStatus = z
  .object({
    supported: z.boolean(),
    configured: z.boolean(),
    available_providers: z.array(z.enum(['grokbot', 'claude'])),
    provider: z.literal(['grokbot', 'claude', null]),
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
    last_http_status: z.int().nullable().optional(),
    ...wakeLimits,
    stalled: z.boolean().optional(),
    manual_retry_available: z.boolean().optional(),
  })
  .meta({ id: 'NativeWakeStatus' });
export const WakeObservationUnavailable = z
  .object({
    supported: z.literal(true),
    load_error: z.literal(true),
    state: z.literal('unavailable'),
  })
  .meta({ id: 'WakeObservationUnavailable' });
export const EventWakeStatus = z
  .object({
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
  })
  .meta({ id: 'EventWakeStatus' });
export const OAuthError = z
  .object({ error: z.string().min(1), error_description: z.string().min(1) })
  .meta({ id: 'OAuthError' });
export const McpHttpError = z
  .object({ error: z.object({ code: z.string().min(1), message: z.string().min(1) }) })
  .meta({ id: 'McpHttpError' });
export const JsonRpcError = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number(), z.null()]),
    error: z.object({ code: z.int(), message: z.string().min(1), data: z.unknown().optional() }),
  })
  .meta({ id: 'JsonRpcError' });

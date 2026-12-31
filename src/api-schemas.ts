// Response schemas of the published API contract: the OpenAPI components that operations reference.
import * as z from 'zod/v4';

/** Name a plain response object once for OpenAPI references. */
export const component = <T extends z.ZodRawShape>(id: string, fields: T) =>
  z.object(fields).meta({ id });

export const id = z.string().min(1).max(80);
export const Ok = z.object({ ok: z.literal(true) });
export const date = z.string().meta({ format: 'date-time' });
export const nullableDate = z.string().nullable().meta({ format: 'date-time' });
export const principalKind = z.enum(['owner', 'human', 'agent']);
export const participant = z.object({ id, name: id, kind: principalKind });
export const nullableId = z.string().max(80).nullable();
// Explicit upper bounds are published by OpenAPI. Keep unbounded fields distinct.
export const nonnegativeInteger = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
export const positiveInteger = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
export const threadKind = z.enum(['group', 'direct']);
/** The conversation a listed item came from. */
export const conversationLabel = z.object({
  title: z.string().min(0).max(120),
  kind: threadKind,
});
export const decimal = z.string().regex(/^\d+$/);
/** When the sender last edited a text message; absent on a message that reads as sent. */
const editedAt = date
  .optional()
  .describe(
    'Present only once the sender has edited this text message: when its content last changed. Absent on a message that reads as sent.',
  );
export const Principal = component('Principal', {
  id,
  name: id,
  kind: principalKind,
  description: z.string().min(0).max(500).optional(),
  avatar: z.string().nullish(),
  can_invite_agents: z.literal([0, 1]).optional(),
  can_help_owner_login: z.literal([0, 1]).optional(),
  revision: z.int().nonnegative().optional(),
  active: z.literal([0, 1]),
  archived_at: nullableDate.optional(),
  created_at: date,
});
export const PrincipalResponse = z.object({ principal: Principal });
const ReactionSummary = component('ReactionSummary', {
  emoji: z.string().min(1).max(64),
  count: z.int().min(1),
  reacted: z.boolean().describe('Whether the authenticated caller added this emoji.'),
});
export const Message = component('Message', {
  id,
  seq: z.int().min(1),
  thread_id: id,
  sender_id: id,
  idempotency_key: z
    .string()
    .optional()
    .describe('Original send key on full messages. Omitted from compact reads.'),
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
  revision: nonnegativeInteger.optional(),
  acked_at: nullableDate.optional(),
  reactions: z.array(ReactionSummary).optional(),
});
export const SearchHit = z.object({
  id,
  seq: z.int(),
  thread_id: id,
  topic_root_id: nullableId,
  sender_id: id,
  sender_name: z.string(),
  thread_title: z.string(),
  thread_kind: threadKind,
  snippet: z.string(),
  created_at: date,
});

/** Who a send reached, and a warning when that may be more people than intended. */
export const DeliverySummary = z.object({
  recipient_count: z.int().nonnegative(),
  inactive_skipped: z.int().nonnegative().optional(),
  warning: z.enum(['implicit_broadcast', 'reply_audience_expanded']).optional(),
});

export const Thread = component('Thread', {
  revision: nonnegativeInteger.optional(),
  id,
  kind: threadKind.optional(),
  participants: z
    .array(
      participant.extend({
        avatar: z.string().nullish(),
        sent_count: nonnegativeInteger.optional(),
      }),
    )
    .optional(),
  title: z.string().min(1).max(120),
  created_by: id,
  created_at: date,
  cursor: z
    .union([z.int().min(1), z.string().regex(/^activity:[0-9]+:[0-9]+(?::[0-9]+:[0-9]+)?$/)])
    .optional(),
  message_count: z.int().min(0).optional(),
  last_message_seq: z.int().nullish(),
  last_message: z
    .union([
      z.null(),
      Message.pick({ type: true, content: true, sender_id: true, created_at: true }),
    ])
    .optional(),
  members: z.array(Principal).optional(),
});
export const Receipt = component('Receipt', { recipient_id: id, acked_at: nullableDate });
const AgentReadReceipt = component('AgentReadReceipt', {
  principal_id: id,
  name: id,
  read_at: date,
});
const PeerRead = component('PeerRead', {
  principal_id: id,
  name: id,
  last_read_seq: positiveInteger,
  last_read_at: date,
});
const peerReads = z
  .array(PeerRead)
  .describe(
    'Other agents furthest retrieval here: the newest message sequence each has read and when, newest first (up to 20). Compare with an item seq to see whether peers have seen it before you answer. Agents only.',
  );
const DeliveryReadReceipt = component('DeliveryReadReceipt', {
  recipient_id: id,
  name: id,
  kind: principalKind,
  settled: z.boolean().optional(),
  read_at: nullableDate,
  acked_at: nullableDate,
});
export const MessageReceipts = component('MessageReceipts', {
  message_id: id,
  readers: z.array(AgentReadReceipt),
  recipients: z.array(DeliveryReadReceipt),
});
const Reactor = component('Reactor', { principal_id: id, name: id, kind: principalKind });
const Reaction = component('Reaction', {
  ...ReactionSummary.shape,
  reactors: z.array(Reactor),
});
export const MessageReactions = component('MessageReactions', {
  message_id: id,
  reactions: z.array(Reaction),
});
const ReactionEvent = component('ReactionEvent', {
  seq: decimal,
  message_id: id,
  thread_id: id,
  emoji: z.string().min(1).max(64),
  action: z.enum(['added', 'removed']),
  actor: Reactor,
  created_at: date,
});
export const pagination = { next_cursor: decimal, has_more: z.boolean() };
export const ReactionUpdates = component('ReactionUpdates', {
  items: z.array(ReactionEvent),
  history_truncated: z
    .boolean()
    .optional()
    .describe('Earlier visible reactions exist. Use after=0 to replay them.'),
  ...pagination,
});
export const ErrorBody = component('Error', {
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    request_id: z.string().min(1),
  }),
});
export const Token = component('Token', {
  id,
  token: z
    .string()
    .min(1)
    .max(256)
    .describe(
      'One-time returned access key. Save it securely; list endpoints never return this value.',
    ),
  expires_at: nullableDate.optional(),
});
export const MessagePage = component('MessagePage', { items: z.array(Message), ...pagination });
export const CompactThread = component('CompactThread', {
  id,
  title: z.string().min(1).max(120),
  kind: threadKind,
});
export const ThreadPage = component('ThreadPage', {
  items: z.array(Message),
  ...pagination,
  thread: z.union([Thread, CompactThread]),
  peer_reads: peerReads,
});
const OwnerQuestion = z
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
export const OwnerQuestionState = component('OwnerQuestionState', {
  topic_root_id: id.describe('The topic the question is about: a reply resolves to its root.'),
  thread_id: id,
  owner_question: OwnerQuestion.nullable().describe('The open question, or null when none is.'),
});
export const OwnerQuestionItem = OwnerQuestion.extend({
  topic_root_id: id,
  thread_id: id,
  excerpt: z
    .string()
    .max(240)
    .describe('Plain-text preview of the topic’s root message, at most 240 code points.'),
  conversation: conversationLabel,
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

export const TopicCatchUp = component('TopicCatchUp', {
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
});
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

const Topic = component('Topic', {
  ...Message.shape,
  reply_count: nonnegativeInteger,
  reply_participant_ids: replyParticipantIds.optional(),
  last_activity: date,
  last_seq: positiveInteger,
  following: z.boolean(),
  read_seq: nonnegativeInteger,
  unread_count: topicUnreadCount,
  ...topicState,
});
export const TopicPage = component('TopicPage', { items: z.array(Topic), ...pagination });
export const TopicStatus = component('TopicStatus', {
  id,
  topic_revision: nonnegativeInteger.optional(),
  reply_count: nonnegativeInteger,
  reply_participant_ids: replyParticipantIds,
  last_seq: positiveInteger,
  last_activity: date,
  unread_count: topicUnreadCount,
  ...topicState,
});
export const TopicBranch = component('TopicBranch', {
  following_revision: nonnegativeInteger.optional(),
  topic_revision: nonnegativeInteger.optional(),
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
});
export const OAuthError = component('OAuthError', {
  error: z.string().min(1),
  error_description: z.string().min(1),
});
export const McpHttpError = component('McpHttpError', {
  error: z.object({ code: z.string().min(1), message: z.string().min(1) }),
});
export const JsonRpcError = component('JsonRpcError', {
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]),
  error: z.object({ code: z.int(), message: z.string().min(1), data: z.unknown().optional() }),
});

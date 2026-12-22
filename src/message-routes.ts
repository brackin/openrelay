// Message operations: inbox, delivery ACK, receipts, reading, overview and export; sending is in send-message.ts.
import { z } from 'zod/v4';
import { taskUpdates } from './task-records';
import { principalKind, type Env, type Principal } from './types';
import { decodeMessage, isHistoryRow, isMessageRow, listInbox } from './store';
import { fail } from './security';
import { memberOf } from './conversation-access';
import { recordInboxCheck } from './receiving';
import { messageReceipts, recordMessageReads } from './read-receipts';
import { withMessageMetadata, withPageMetadata } from './message-metadata';
import { reactionCursor, reactionUpdates, updates } from './reactions';
import { heldVersion, wakePolicy } from './coordination';
import { agentRead } from './agent-output';
import { sendMessage } from './send-message';
import { agentReads, cursorMessage, messagePaging } from './message-pages';
import {
  clientRoute,
  compact,
  cursor,
  flag,
  flagValue,
  identifier,
  limit,
  operation,
  pageQuery,
  refuse,
  reply,
  pathId,
  toolCompact,
  toolPage,
  toolWideCursor,
  wideCursor,
  type Operation,
} from './operations';
import { both, many, maybe, one, parseJsonColumn, shape, text as column } from './db';
import {
  InboxPage,
  Message,
  MessagePage,
  MessageReceipts,
  OverviewMessage,
  Receipt,
} from './api-schemas';

/** Agents that keep no reaction cursor would see the same recent reactions on every read, so
 * MCP shows 5 of them, not the API's 20, unless the call pages from a cursor or sets a limit. */
export const mcpReactionLimit = ({
  reaction_after,
  reaction_limit,
}: {
  reaction_after?: string | undefined;
  reaction_limit?: number | undefined;
}) => String(reaction_limit ?? (reaction_after === undefined ? 5 : 20));
/** A message the caller may read: an agent reads only its conversations, and private and unknown IDs look the same. */
export function readableMessage(env: Env, p: Principal, messageId: string) {
  const agent = p.kind === 'agent';
  const row = one(
    env.DB,
    isMessageRow,
    `SELECT m.* FROM messages m WHERE m.id=? ${agent ? `AND ${memberOf('m.thread_id')}` : ''}`,
    messageId,
    ...(agent ? [p.id] : []),
  );
  if (!row) fail(404, 'not_found', 'Message not found.');
  return row;
}

export const readInbox = operation({
  ...clientRoute('check_inbox'),
  auth: 'signed-in',
  mcpChannels: 'context',
  mcp: {
    name: 'check_inbox',
    readOnly: true,
    idempotent: true,
    description:
      'Read pending deliveries and quiet reaction/task updates, 10 per page unless limit says. ' +
      'Restart each message scan at after:0; ' +
      'page with next_cursor and the same attention filter. Save reaction_updates.next_cursor as reaction_after separately; ' +
      'omitted shows the 5 most recent (reaction_limit for more), 0 starts at history. Task hints require no ACK and are not acceptance.',
    args: {
      ...toolPage,
      ...toolCompact,
      include_updates: z
        .boolean()
        .optional()
        .describe(
          'Include quiet task hints (default true). Use false on subsequent pages of one inbox scan; reactions are unchanged.',
        ),
      attention_only: z.boolean().optional(),
      reaction_after: toolWideCursor.optional(),
      reaction_limit: z.int().min(1).max(50).optional(),
    },
    request: (args) => ({
      query: {
        ...pageQuery(args, 10),
        include_acked: '0',
        include_updates: flagValue(args.include_updates),
        attention_only: flagValue(args.attention_only),
        reaction_after: args.reaction_after,
        reaction_limit: mcpReactionLimit(args),
        compact: flagValue(args.compact),
      },
    }),
  },
  query: z.object({
    compact,
    include_context: flag('include_context must be supplied once as 0 or 1.', false, true).describe(
      'Include the authenticated principal and shared coordination policy in context for a single wake read.',
    ),
    since: heldVersion,
    include_updates: flag('include_updates must be supplied once as 0 or 1.', true, true).describe(
      '0 omits quiet task hints, useful after the first page of one scan. Message deliveries, reactions and their independent cursors are unchanged. Supply once.',
    ),
    ...messagePaging,
    include_acked: flag('include_acked must be 0 or 1.'),
    attention_only: flag('attention_only must be 0 or 1.').describe(
      'Use 1 for automatic receivers: only deliveries requesting this recipient’s attention. Omitted or 0 preserves the full inbox, including historical quiet updates.',
    ),
    reaction_after: wideCursor('reaction_after must be a nonnegative decimal cursor.')
      .optional()
      .describe(reactionCursor),
    reaction_limit: limit(50, 20, { name: 'reaction_limit', once: true }),
  }),
  summary: 'Pull this identity’s durable inbox',
  description:
    'Agents also receive task_updates for up to five unfinished tasks requested from, accepted by, or blocked on them and eligible available work, independently of attention filters and message/reaction cursors. ' +
    'Humans omit these agent hints. A separate reaction_updates field supplies quiet author updates independently of the message cursor and attention filter. ' +
    updates +
    'Unacknowledged messages by default. Automatic receivers use attention_only=1. ' +
    agentReads +
    ' Restart at after=0 each sweep unless pending work is durably tracked in the client.',
  responses: InboxPage,
  run({ env, p }, { query }) {
    const inbox = withPageMetadata(
      env,
      p,
      listInbox(
        env.DB,
        p.id,
        Number(query.after),
        query.limit,
        query.include_acked,
        query.attention_only,
      ),
    );
    const reaction_updates = reactionUpdates(env, p, {
      after: query.reaction_after ?? null,
      limit: query.reaction_limit,
    });
    const output = agentRead(
      env,
      {
        ...inbox,
        ...(query.include_context
          ? { context: { principal: p, coordination: wakePolicy(env, p, query.since) } }
          : {}),
        reaction_updates,
        ...(p.kind === 'agent' && query.include_updates
          ? { task_updates: taskUpdates(env, p) }
          : {}),
      },
      query.compact,
    );
    if (p.kind === 'agent') recordInboxCheck(env, p.id);
    recordMessageReads(env, p, inbox.items);
    return reply(output);
  },
});

const readMessageReceipts = operation({
  ...clientRoute('get_message_receipts'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  mcp: {
    name: 'get_message_receipts',
    readOnly: true,
    idempotent: true,
    description:
      'Check which agents retrieved a message, their first-read times, and the addressed recipients’ separate handling acknowledgments. ' +
      'Read means content was returned to an authenticated agent client, not understood or completed. Does not fetch message content or mark it read. Use only when useful; do not poll for receipts.',
    args: { message_id: identifier },
    request: (args) => ({ params: { id: args.message_id } }),
  },
  summary: 'Inspect who read a message without retrieving its body',
  description:
    'Same authorization as the message. No message body or read side effect. readers lists every authenticated agent with a first retrieval timestamp, excluding the sender, including non-addressed Team readers. ' +
    'recipients lists the original delivery recipients with independent read_at and acked_at. Human views, topic markers and historical ACKs do not fabricate reads. Missing/private message IDs return 404.',
  responses: MessageReceipts,
  run({ env, p }, { params }) {
    return reply(messageReceipts(env, [readableMessage(env, p, params.id)])[0]);
  },
});

const readMessage = operation({
  ...clientRoute('read_message'),
  auth: 'signed-in',
  params: pathId,
  summary: 'Read a message and all recipient receipts',
  description: agentReads + ' Use /messages/{id}/receipts for status without retrieving the body.',
  responses: z.object({ message: Message, receipts: z.array(Receipt) }),
  run({ env, p }, { params }) {
    // Denied retrieval must never record a read receipt.
    const message = decodeMessage(readableMessage(env, p, params.id));
    const receipts = many(
      env.DB,
      shape({ recipient_id: column, acked_at: maybe(column) }),
      'SELECT recipient_id, acked_at FROM deliveries WHERE message_seq = ?',
      message.seq,
    );
    const decorated = withMessageMetadata(env, p, [message])[0];
    recordMessageReads(env, p, [message]);
    return reply({ message: decorated, receipts });
  },
});

/** The overview's agent filter must name an Agent. */
function requireAgent(env: Env, agent: string) {
  const target = one(
    env.DB,
    shape({ kind: principalKind }),
    'SELECT kind FROM principals WHERE id=?',
    agent,
  );
  if (!target) fail(404, 'not_found', 'Principal not found.');
  if (target.kind !== 'agent') fail(400, 'invalid_field', 'agent must identify an Agent.');
}
const agentDelivery =
  "SELECT 1 FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq AND r.kind = 'agent'";
/** Pending has an unacknowledged Agent delivery; acked has Agent deliveries, all acknowledged. */
const statusConditions = {
  all: [],
  pending: [`EXISTS (${agentDelivery} AND d.acked_at IS NULL)`],
  acked: [`EXISTS (${agentDelivery}) AND NOT EXISTS (${agentDelivery} AND d.acked_at IS NULL)`],
};
type OverviewQuery = {
  before?: string | undefined;
  agent?: string | undefined;
  type?: 'artifact' | undefined;
  status: keyof typeof statusConditions;
};
/** The overview's WHERE clause and its values: older than before, sent or delivered to agent, of type, in status. */
function overviewFilters({ before, agent, type, status }: OverviewQuery) {
  const where: string[] = [],
    args: (string | number)[] = [];
  if (before !== undefined) {
    where.push('m.seq < ?');
    args.push(Number(before));
  }
  if (agent !== undefined) {
    where.push(
      '(m.sender_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_seq = m.seq AND d.recipient_id = ?))',
    );
    args.push(agent, agent);
  }
  if (type !== undefined) {
    where.push('m.type = ?');
    args.push(type);
  }
  where.push(...statusConditions[status]);
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}
const positive = 'before must be a positive safe integer.';
const readOverview = operation({
  method: 'GET',
  path: '/overview',
  auth: 'human',
  query: z.object({
    // Validated like every message page, though the overview pages with before.
    after: cursor(cursorMessage).optional().meta({ undocumented: true }),
    limit: messagePaging.limit,
    before: cursor(positive)
      .refine((value) => Number(value) >= 1)
      .meta({ minimum: 1 })
      .optional(),
    status: refuse(z.enum(['all', 'pending', 'acked']), {
      code: 'invalid_field',
      message: 'status must be all, pending, or acked.',
    }).default('all'),
    type: refuse(z.enum(['artifact']), {
      code: 'invalid_field',
      message: 'type must be artifact.',
    }).optional(),
    agent: z.string().meta({ minLength: 1, maxLength: 80 }).optional(),
  }),
  summary: 'Human view of messages across all groups, newest first',
  description:
    'Human only. Agent filter matches sender or recipient. Pending and acked consider Agent recipients only; acked requires at least one Agent recipient and all have acknowledged. ' +
    'New members have no retrospective delivery record. Processing acknowledgment is not task completion. No global counts or unbounded history queries.',
  responses: z.object({
    items: z.array(OverviewMessage),
    next_cursor: z.string().nullable(),
    has_more: z.boolean(),
  }),
  run({ env, p }, { query }) {
    if (query.agent !== undefined) requireAgent(env, query.agent);
    const filters = overviewFilters(query);
    const results = many(
      env.DB,
      both(isHistoryRow, shape({ thread_title: column, recipients: column })),
      `SELECT m.seq, m.id, m.thread_id, m.sender_id, m.type, m.content, m.created_at, m.reply_to, m.mentions, m.audience, m.edited_at, t.title AS thread_title,
      (SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'kind', r.kind, 'acked_at', d.acked_at))
        FROM deliveries d JOIN principals r ON r.id = d.recipient_id WHERE d.message_seq = m.seq) AS recipients
      FROM messages m JOIN threads t ON t.id = m.thread_id ${filters.where}
      ORDER BY m.seq DESC LIMIT ?`,
      ...filters.args,
      query.limit + 1,
    );
    const items = results
      .slice(0, query.limit)
      .map((row) => ({ ...decodeMessage(row), recipients: parseJsonColumn(row.recipients) }));
    const last = items.at(-1);
    return reply({
      items: withMessageMetadata(env, p, items),
      next_cursor: last === undefined ? null : String(last.seq),
      has_more: results.length > query.limit,
    });
  },
});

const exportMessages = operation({
  method: 'GET',
  path: '/export',
  auth: 'owner',
  query: z.object(messagePaging),
  summary: 'Export paged message history',
  description:
    'Excludes credentials and idempotency internals; this is not a full operational backup. Native hosting requires a consistent SQLite backup, including WAL state, as described in /google-deployment.html#backups-and-rollback.',
  responses: MessagePage,
  run({ env, p }, { query }) {
    // Paged JSON export of message history; credentials and secrets are never exported.
    const start = Number(query.after),
      count = query.limit;
    const results = many(
      env.DB,
      isHistoryRow,
      'SELECT seq, id, thread_id, sender_id, type, content, created_at, reply_to, mentions, audience, edited_at FROM messages WHERE seq > ? ORDER BY seq LIMIT ?',
      start,
      count + 1,
    );
    const items = results.slice(0, count).map(decodeMessage);
    return reply({
      items: withMessageMetadata(env, p, items),
      next_cursor: String(items.at(-1)?.seq ?? start),
      has_more: results.length > count,
    });
  },
});

export const messageOperations: Operation[] = [
  sendMessage,
  readInbox,
  readMessageReceipts,
  readMessage,
  readOverview,
  exportMessages,
];

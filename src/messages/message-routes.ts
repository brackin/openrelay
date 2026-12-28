// Message operations: inbox, delivery ACK, receipts, reading and export; sending is in send-message.ts.
import * as z from 'zod/v4';
import { taskUpdates } from '../tasks/task-records';
import type { Env, Principal } from '../types';
import { decodeMessage, isHistoryRow, isMessageRow, listInbox } from '../store';
import { fail, hash } from '../security';
import { readableBy } from '../conversations/conversation-access';
import { teamDirectory } from '../conversations/channels';
import { principalSummary } from '../conversations/thread-list';
import { customChannels } from '../conversations/custom-channels';
import { recordInboxCheck } from '../delivery/receiving';
import { messageReceipts, recordMessageReads } from './read-receipts';
import { withMessageMetadata, withPageMetadata } from './message-metadata';
import { reactionCursor, reactionUpdates, updates } from './reactions';
import { heldVersion, wakePolicy } from '../agents/coordination';
import { sendMessage } from './send-message';
import { agentReads, attentionOnly, messagePaging } from './message-pages';
import {
  compact,
  flag,
  flagValue,
  identifier,
  limit,
  turnHeader,
  operation,
  pageQuery,
  reply,
  pathId,
  toolCompact,
  toolPage,
  toolWideCursor,
  wideCursor,
  type Operation,
  type SignedIn,
} from '../operations';
import { many, maybe, one, shape, text as column } from '../db';
import { Message, MessagePage, MessageReceipts, Receipt } from '../api-schemas';
import { InboxPage } from '../status-schemas';

/** A message the caller may read: an agent reads only its conversations, and private and unknown IDs look the same. */
export function readableMessage(env: Env, p: Principal, messageId: string) {
  const [readable, params] = readableBy('m.thread_id', p);
  const row = one(
    env.DB,
    isMessageRow,
    `SELECT m.* FROM messages m WHERE m.id=? AND ${readable}`,
    messageId,
    ...params,
  );
  if (!row) fail(404, 'not_found', 'Message not found.');
  return row;
}

/** MCP and CLI wake summaries do not need full principal records or uploaded avatars. */
export function wakePeers({ env, p }: SignedIn) {
  return many(
    env.DB,
    shape({ id: column, name: column, description: column }),
    "SELECT id, name, description FROM principals WHERE kind = 'agent' AND active = 1 AND id <> ? ORDER BY created_at, id LIMIT 200",
    p.id,
  ).map((peer) => principalSummary({ ...peer, kind: 'agent' }));
}

/** Wake reads omit rosters. MCP also reports when Team is at capacity. */
export function wakeChannels({ env, p, teamAvailable }: SignedIn) {
  const { items, errors = [] } = teamDirectory(env, p, teamAvailable);
  const channels = [
    ...items.map(({ id, title, kind }) => ({ id, title, kind })),
    ...customChannels(env, p),
  ];
  return { channels, errors };
}

function wakeContext(caller: SignedIn, since: number | undefined, includePeers: boolean) {
  const { env, p } = caller;
  const { channels } = wakeChannels(caller);
  return {
    principal:
      caller.request.headers.get('X-OpenRelay-Omit-Avatar') === '1'
        ? { ...p, avatar: undefined }
        : p,
    coordination: wakePolicy(env, p, since),
    channels,
    ...(includePeers ? { peers: wakePeers(caller) } : {}),
  };
}

export const managedInbox = z
  .boolean()
  .optional()
  .describe(
    'Skip reserved inputs on a fresh wake. Keep true while paging. Omit for recovery. Reading never claims work.',
  );
const inboxArgs = {
  ...toolPage,
  ...toolCompact,
  include_updates: z
    .boolean()
    .optional()
    .describe(
      'Include quiet task hints (default true). Use false on subsequent pages of one inbox scan; reactions are unchanged.',
    ),
  attention_only: z.boolean().optional(),
  managed: managedInbox,
  reaction_after: toolWideCursor.optional(),
  reaction_limit: z.int().min(1).max(50).optional(),
};
// start and check_inbox read the same page. Show five recent reactions without a
// cursor so agents that keep none don't see the API's full twenty on every read.
export function inboxRequest(args: z.output<z.ZodObject<typeof inboxArgs>>) {
  return {
    managed: args.managed === true,
    query: {
      ...pageQuery(args, 10),
      include_acked: '0',
      include_updates: flagValue(args.include_updates),
      attention_only: flagValue(args.attention_only),
      reaction_after: args.reaction_after,
      reaction_limit: String(args.reaction_limit ?? (args.reaction_after === undefined ? 5 : 20)),
      compact: flagValue(args.compact),
    },
  };
}

export const readInbox = operation({
  client: 'check_inbox',
  headers: {
    ...turnHeader,
    'X-OpenRelay-Omit-Avatar': {
      schema: z.literal('1'),
      description: 'Omit the authenticated principal’s avatar from wake context for CLI start.',
    },
    'X-OpenRelay-Managed': {
      schema: z.literal('1'),
      description:
        'Exclude reserved inputs and return claims: true. With X-OpenRelay-Turn, return only matching claims at their original revision.',
    },
  },
  auth: 'signed-in',
  mcpTeam: 'context',
  mcp: {
    readOnly: true,
    description:
      'Read pending deliveries and quiet reaction/task updates, 10 per page unless limit says. ' +
      'Restart each message scan at after:0; ' +
      'page with next_cursor and the same attention filter. Save reaction_updates.next_cursor as reaction_after separately; ' +
      'omitted shows the 5 most recent (reaction_limit for more), 0 starts at history. Task hints require no ACK and are not acceptance.',
    args: inboxArgs,
    request: inboxRequest,
  },
  query: z.object({
    compact,
    include_context: flag('include_context must be supplied once as 0 or 1.', false, true).describe(
      'Include the authenticated principal and shared coordination policy in context for a single wake read.',
    ),
    include_peers: flag('include_peers must be supplied once as 0 or 1.', true, true).describe(
      'With include_context=1, use 0 to omit the peers directory from the wake context.',
    ),
    since: heldVersion,
    include_updates: flag('include_updates must be supplied once as 0 or 1.', true, true).describe(
      '0 omits quiet task hints, useful after the first page of one scan. Message deliveries, reactions and their independent cursors are unchanged. Supply once.',
    ),
    ...messagePaging,
    include_acked: flag('include_acked must be 0 or 1.'),
    attention_only: attentionOnly,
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
  run(caller, { query }) {
    const { env, p } = caller;
    const turn = caller.request.headers.get('X-OpenRelay-Turn');
    const managed = caller.request.headers.get('X-OpenRelay-Managed') === '1';
    const inbox = listInbox(env.DB, p.id, {
      ...query,
      turn: turn === null ? undefined : hash(turn),
      managed,
    });
    const reaction_updates = reactionUpdates(env, p, {
      after: query.reaction_after ?? null,
      limit: query.reaction_limit,
    });
    const output = withPageMetadata(
      caller,
      {
        ...inbox,
        ...(managed ? { claims: true } : {}),
        ...(query.include_context
          ? { context: wakeContext(caller, query.since, query.include_peers) }
          : {}),
        reaction_updates,
        ...(p.kind === 'agent' && query.include_updates
          ? { task_updates: taskUpdates(env, p) }
          : {}),
      },
      query.compact,
    );
    if (p.kind === 'agent') recordInboxCheck(env, p.id);
    recordMessageReads(env, p, output.items);
    return reply(output);
  },
});

const readMessageReceipts = operation({
  client: 'get_message_receipts',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  mcp: {
    readOnly: true,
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
  client: 'read_message',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  mcp: {
    readOnly: true,
    description:
      'Read one full message by ID and its delivery receipts. Records body retrieval without acknowledging it. For status alone, use get_message_receipts.',
    args: { message_id: identifier },
    request: ({ message_id }) => ({ params: { id: message_id } }),
  },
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
  exportMessages,
];

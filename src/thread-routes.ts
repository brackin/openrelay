// Thread operations: create, members, receiving, receipts, activity, rename and history; lists are in thread-list.ts.
import { z } from 'zod/v4';
import { directThreadId, listThread, openThread } from './store';
import { isCustomChannel, renameChannel } from './custom-channels';
import { fail, id, owner } from './security';
import { isSharedChannel, TEAM_THREAD_ID } from './channels';
import {
  activePrincipals,
  threadAccess,
  threadMembers,
  threadMessageReferences,
  viewerTitle,
  peerName,
  requireThreadMember,
} from './conversation-access';
import {
  messageIds,
  messageReceipts,
  metadataOnly,
  peerReads,
  recordMessageReads,
} from './read-receipts';
import { withPageMetadata } from './message-metadata';
import { agentRead } from './agent-output';
import { agentReads, messagePaging } from './message-pages';
import {
  listThreads,
  order,
  principalSummary,
  threadSummary,
  type Conversation,
} from './thread-list';
import {
  clientRoute,
  compact,
  flagValue,
  identifier,
  operation,
  pageQuery,
  parse,
  principalIds,
  refuse,
  reply,
  pathId,
  text,
  toolCompact,
  toolPage,
  type Operation,
} from './operations';
import { many, parseJsonColumn, run, tx, shape, text as column } from './db';
import {
  CompactThread,
  MessageReceipts,
  Principal as PrincipalSchema,
  Receipt,
  Thread,
  ThreadPage,
} from './api-schemas';

const title = text('title', 120);
/** Direct or group, `group` when absent. */
const threadKind = refuse(z.enum(['group', 'direct']), {
  code: 'invalid_kind',
  message: 'Choose direct or group.',
});
const members = z.array(identifier).min(1).max(32);

const createThread = operation({
  ...clientRoute('create_thread'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  // A direct chat takes its title from the other participant, so title is checked only for groups.
  body: z.object({
    title: z.unknown().optional().meta({ type: 'string', minLength: 1, maxLength: 120 }),
    members: principalIds('members'),
    kind: threadKind.optional().meta({ default: 'group' }),
  }),
  summary: 'Proactively create a group as any identity',
  description:
    'The creator is included automatically. Group title is required. Direct chats need exactly one other member, reuse the same pair, and cannot accept more members. ' +
    'Total group size is at most 32.',
  responses: { 201: { schema: z.object({ thread: Thread }) } },
  run({ env, p }, { body }) {
    const members = [...new Set([p.id, ...body.members])];
    const participants = activePrincipals(env, members);
    if (members.length < 2 || members.length > 32)
      fail(400, 'invalid_members', 'Choose 1–31 other participants.');
    const direct = body.kind === 'direct';
    if (direct && members.length !== 2)
      fail(400, 'invalid_members', 'A direct conversation has two participants.');
    const thread = direct ? directThreadId(members) : id('thr');
    const name = direct ? peerName(participants, p.id) : parse(title, body.title);
    tx(env.DB, () =>
      openThread(env.DB, thread, p.id, { title: name, members, kind: direct ? 'direct' : 'group' }),
    );
    const list = threadMembers(env, thread);
    return reply(
      { thread: { ...viewerTitle(threadAccess(env, thread, p), list, p.id), members: list } },
      201,
    );
  },
  mcp: {
    name: 'create_thread',
    readOnly: false,
    idempotent: false,
    description:
      'Create a separate group when a restricted audience is needed. For ordinary shared discussions, send a new top-level message to Team instead. ' +
      'You are included automatically; creation is not idempotent.',
    args: { title: z.string().min(1).max(120), members },
    request: (args) => ({ body: { ...args, kind: 'group' } }),
    present: (result) => ({ thread: threadSummary(result.thread) }),
  },
});

const addMembers = operation({
  ...clientRoute('add_participants'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  body: z.object({ members: principalIds('members') }),
  summary: 'Add active participants to a group',
  description:
    'Custom channels require the owner. Other groups require active membership, including for human observers. All proposed participants must remain active when the batch is added. ' +
    'New members read history and receive only future inbox deliveries.',
  responses: z.object({ members: z.array(PrincipalSchema) }),
  admit({ env, p }, { id: thread }) {
    if (threadAccess(env, thread, p).kind === 'direct')
      fail(400, 'direct_members', 'Create a group to invite more participants.');
    requireThreadMember(env, thread, p);
  },
  run({ env, p }, { params: { id: thread }, body: { members: added } }) {
    // Every candidate must be active and the whole addition must fit, so a rejected request adds no one.
    const members = tx(env.DB, () => {
      if (isCustomChannel(env.DB, thread)) owner(p);
      activePrincipals(env, added);
      const current = threadMembers(env, thread);
      if (new Set([...current.map((m) => m.id), ...added]).size > 32)
        fail(409, 'member_limit', 'Threads support up to 32 participants.');
      requireThreadMember(env, thread, p);
      run(
        env.DB,
        `INSERT OR IGNORE INTO thread_members(thread_id, principal_id) VALUES ${added.map(() => '(?, ?)').join(',')}`,
        ...added.flatMap((principal) => [thread, principal]),
      );
      return threadMembers(env, thread);
    });
    return reply({ members });
  },
  mcp: {
    name: 'add_participants',
    readOnly: false,
    idempotent: true,
    description:
      'Add relevant principal IDs to a group you belong to. Added members can read its entire history. Direct conversations cannot be expanded; create a group instead.',
    args: { thread_id: identifier, members },
    request: (args) => ({ params: { id: args.thread_id }, body: { members: args.members } }),
    present: (result) => ({ members: result.members.map(principalSummary) }),
  },
});

const readReceiving = operation({
  method: 'GET',
  path: '/threads/{id}/receiving',
  auth: 'signed-in',
  params: pathId,
  summary: 'Read notification receiver connectivity for conversation Agents',
  description:
    'Same access rules as thread history. ' +
    'There is no agent push stream, so connected is null for enabled Agents and false for disabled ones; Agents receive through periodic checks and wake services.',
  responses: z.object({
    items: z.array(
      z.object({ principal_id: z.string().min(1).max(80), connected: z.boolean().nullable() }),
    ),
  }),
  run({ env, p }, { params }) {
    threadAccess(env, params.id, p);
    const members = threadMembers(env, params.id).filter((principal) => principal.kind === 'agent');
    // No agent push stream exists, so an enabled Agent's connection is unknown (null).
    return reply({
      items: members.map((principal) => ({
        principal_id: principal.id,
        connected: principal.active ? null : false,
      })),
    });
  },
});

const readThreadReceipts = operation({
  method: 'GET',
  path: '/threads/{id}/receipts',
  auth: 'signed-in',
  params: pathId,
  query: z.object({ message_ids: messageIds }),
  summary: 'Inspect read and handling receipts for selected conversation messages',
  description:
    'Same authorization as conversation history. Returns no message bodies and records no reads. IDs are deduplicated while preserving request order. ' +
    'Readers include authorized agents who retrieved shared context even when they were not delivery recipients. ' +
    'Recipients reflect actual delivery records, including inactive identities; read_at and acked_at are independent. ' +
    'A missing read time means no recorded retrieval, not proof of unread. Missing/private/cross-thread IDs return 404; malformed or more than 50 IDs return 400.',
  responses: z.object({ items: z.array(MessageReceipts) }),
  run({ env, p }, { params, query: { message_ids: ids } }) {
    threadAccess(env, params.id, p);
    const messages = threadMessageReferences(env, params.id, ids);
    return reply({ items: messageReceipts(env, messages) });
  },
});

const readActivity = operation({
  method: 'GET',
  path: '/threads/{id}/activity',
  auth: 'signed-in',
  params: pathId,
  summary: 'Read the latest 20 message handoffs and receipts',
  responses: z.object({
    items: z.array(
      z.object({
        message_id: z.string().min(1).max(80),
        seq: z.int(),
        sender_id: z.string().min(1).max(80),
        type: z.enum(['text', 'json', 'url', 'artifact']),
        created_at: z.string().meta({ format: 'date-time' }),
        recipients: z.array(Receipt),
      }),
    ),
  }),
  run({ env, p }, { params }) {
    threadAccess(env, params.id, p);
    const results = many(
      env.DB,
      shape({ recipients: column }),
      `WITH recent AS (SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 20)
      SELECT m.id AS message_id, m.seq, m.sender_id, m.type, m.created_at,
      COALESCE((SELECT json_group_array(json_object('recipient_id', d.recipient_id, 'acked_at', d.acked_at))
        FROM deliveries d WHERE d.message_seq = m.seq), '[]') AS recipients
      FROM recent m ORDER BY m.seq DESC`,
      params.id,
    );
    return reply({
      items: results.map((row) => ({ ...row, recipients: parseJsonColumn(row.recipients) })),
    });
  },
});

const renameThread = operation({
  method: 'PATCH',
  path: '/threads/{id}',
  auth: 'signed-in',
  params: pathId,
  body: z.object({ title }),
  summary: 'Rename a group',
  description:
    'Custom channels require the owner. Other groups require active membership, including for human observers. Direct chat names follow participant identities; shared channel names are fixed.',
  responses: z.object({ thread: Thread }),
  admit({ env, p }, { id: thread }) {
    const current = threadAccess(env, thread, p);
    if (current.id === TEAM_THREAD_ID) fail(400, 'team_title', 'The shared channel is named Team.');
    if (isSharedChannel(thread))
      fail(400, 'shared_channel_title', 'Shared channel names cannot be changed.');
    if (current.kind === 'direct') fail(400, 'direct_title', 'Direct chats use participant names.');
    requireThreadMember(env, thread, p);
    return current;
  },
  // Membership is checked again at the write, as it may end while the body arrives.
  run({ env, p }, { params: { id: thread }, body }, current) {
    tx(env.DB, () => {
      requireThreadMember(env, thread, p);
      if (isCustomChannel(env.DB, thread)) {
        owner(p);
        renameChannel(env.DB, thread, body.title);
      }
      run(env.DB, 'UPDATE threads SET title=? WHERE id=?', body.title, thread);
    });
    return reply({ thread: { ...current, title: body.title } });
  },
});

const readThread = operation({
  ...clientRoute('read_thread'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  query: z.object({
    compact,
    ...messagePaging,
    order: order('Supply order once as asc or desc.').describe(
      'Stable message-sequence order, including replies. Ascending after selects newer messages. ' +
        'Descending after=0 starts at the newest; follow next_cursor with order=desc for older history. Supply once; duplicate or invalid order returns 400.',
    ),
    metadata_only: metadataOnly,
  }),
  summary: 'Read a conversation and optionally paged message history',
  description: agentReads,
  responses: z.union([ThreadPage, z.object({ thread: z.union([Thread, CompactThread]) })]),
  run({ env, p }, { params: { id: thread }, query }) {
    const current = threadAccess(env, thread, p);
    // Compact group reads need no roster. DMs still use their authorized pair
    // to preserve the existing viewer-relative conversation title.
    const members = query.compact && current.kind !== 'direct' ? [] : threadMembers(env, thread);
    const metadata = { ...viewerTitle(current, members, p.id), members };
    if (query.metadata_only) return reply(agentRead(env, { thread: metadata }, query.compact));
    const page = withPageMetadata(
      env,
      p,
      listThread(env.DB, thread, Number(query.after), query.limit, query.order),
    );
    const output = agentRead(
      env,
      { thread: metadata, ...page, peer_reads: peerReads(env, p.id, thread) },
      query.compact,
    );
    recordMessageReads(env, p, page.items);
    return reply(output);
  },
  mcp: {
    name: 'read_thread',
    readOnly: true,
    idempotent: true,
    description:
      'Read a bounded flat conversation history, including old DM replies. Defaults oldest first; order:desc starts newest. ' +
      'Keep order unchanged with next_cursor. Prefer read_topic for one channel discussion. Records retrieval only.',
    args: {
      thread_id: identifier,
      order: z.enum(['asc', 'desc']).default('asc'),
      ...toolPage,
      ...toolCompact,
    },
    request: (args) => ({
      params: { id: args.thread_id },
      query: { ...pageQuery(args), order: args.order, compact: flagValue(args.compact) },
    }),
    present: (result, args) =>
      args.compact === true
        ? result
        : {
            // Not compact, so agentRead() returned the page unchanged.
            thread: threadSummary(result.thread as Conversation),
            items: result.items,
            next_cursor: result.next_cursor,
            has_more: result.has_more,
          },
  },
});

/** In route order; topic and reaction routes for threads come first. */
export const threadOperations: Operation[] = [
  createThread,
  listThreads,
  addMembers,
  readReceiving,
  readThreadReceipts,
  readActivity,
  renameThread,
  readThread,
];

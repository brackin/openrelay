// Thread operations: create, members, receipts, rename and history; lists are in thread-list.ts.
import * as z from 'zod/v4';
import { directThreadId, insertMembers, messageHistory, openThread } from '../store';
import { isCustomChannel, renameChannel } from './custom-channels';
import { fail, id, owner } from '../security';
import { isSharedChannel, TEAM_THREAD_ID } from './channels';
import {
  activePrincipals,
  threadAccess,
  threadMembers,
  threadMessageReferences,
  threadMetadata,
  peerName,
  requireThreadMember,
} from './conversation-access';
import {
  messageId,
  messageIds,
  messageReceipts,
  metadataOnly,
  peerReads,
  recordMessageReads,
} from '../messages/read-receipts';
import { withPageMetadata } from '../messages/message-metadata';
import { projectMessagePage, agentReads, messagePaging } from '../messages/message-pages';
import { listThreads, order, principalSummary, threadSummary } from './thread-list';
import {
  compact,
  documented,
  identifier,
  toolMembers,
  ifMatch,
  receiptHeader,
  operation,
  historyQuery,
  parse,
  principalIds,
  refuse,
  reply,
  pathId,
  text,
  historyPage,
  type Operation,
  type SignedIn,
} from '../operations';
import { beginWrite, checkVersion } from '../write-receipts';
import { run, tx } from '../db';
import {
  CompactThread,
  MessageReceipts,
  Principal as PrincipalSchema,
  Thread,
  ThreadPage,
} from '../api-schemas';

const title = text('title', 120);
/** Direct or group, `group` when absent. */
const threadKind = refuse(z.enum(['group', 'direct']), {
  code: 'invalid_kind',
  message: 'Choose direct or group.',
});

const createThread = operation({
  client: 'create_thread',
  headers: receiptHeader,
  auth: 'signed-in',
  mcpChannels: 'fresh',
  // A direct chat takes its title from the other participant, so title is checked only for groups.
  body: z.object({
    title: documented({ type: 'string', minLength: 1, maxLength: 120 }),
    members: principalIds('members'),
    kind: threadKind.optional().meta({ default: 'group' }),
  }),
  summary: 'Proactively create a group as any identity',
  description:
    'The creator is included automatically. Group title is required. Direct chats need exactly one other member, reuse the same pair, and cannot accept more members. ' +
    'Total group size is at most 32.',
  responses: { 201: { schema: z.object({ thread: Thread }) } },
  run(c, { body }) {
    const { env, p } = c;
    const members = [...new Set([p.id, ...body.members])];
    const participants = activePrincipals(env, members);
    if (members.length < 2 || members.length > 32)
      fail(400, 'invalid_members', 'Choose 1–31 other participants.');
    const direct = body.kind === 'direct';
    if (direct && members.length !== 2)
      fail(400, 'invalid_members', 'A direct conversation has two participants.');
    let thread = direct ? directThreadId(members) : id('thr');
    const name = direct ? peerName(participants, p.id) : parse(title, body.title);
    tx(env.DB, () => {
      const prior = beginWrite(c, body, thread);
      if (prior?.resource != null) {
        thread = prior.resource;
        return;
      }
      openThread(env.DB, {
        id: thread,
        createdBy: p.id,
        title: name,
        members,
        kind: body.kind ?? 'group',
      });
    });
    return reply({ thread: threadMetadata({ env, p }, threadAccess(env, thread, p), false) }, 201);
  },
  mcp: {
    readOnly: false,
    idempotent: false,
    description:
      'Create a separate group when a restricted audience is needed. For ordinary shared discussions, send a new top-level message to Team instead. ' +
      'You are included automatically; supply idempotency_key to retry group creation safely.',
    args: {
      title: z.string().min(1).max(120),
      members: toolMembers,
      idempotency_key: z.string().min(1).max(128).optional(),
    },
    request: ({ idempotency_key, ...args }) => ({
      ...(idempotency_key !== undefined ? { key: idempotency_key } : {}),
      body: { ...args, kind: 'group' },
    }),
    present: (result) => ({ thread: threadSummary(result.thread) }),
  },
});

const addMembers = operation({
  client: 'add_participants',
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
      insertMembers(env.DB, { id: thread, members: added });
      return threadMembers(env, thread);
    });
    return reply({ members });
  },
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'Add relevant principal IDs to a group you belong to. Added members can read its entire history. Direct conversations cannot be expanded; create a group instead.',
    args: { thread_id: identifier, members: toolMembers },
    request: (args) => ({ params: { id: args.thread_id }, body: { members: args.members } }),
    present: (result) => ({ members: result.members.map(principalSummary) }),
  },
});

const readThreadReceipts = operation({
  client: 'get_thread_receipts',
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  query: z.object({ message_ids: messageIds }),
  mcp: {
    readOnly: true,
    description:
      'Check agent retrieval and delivery acknowledgments for up to 50 messages in one conversation, in request order without duplicates. No message bodies, reads or acknowledgments are created.',
    args: { thread_id: identifier, message_ids: z.array(messageId).min(1).max(50) },
    request: ({ thread_id, message_ids }) => ({
      params: { id: thread_id },
      query: { message_ids: message_ids.join(',') },
    }),
  },
  summary: 'Inspect read and handling receipts for selected conversation messages',
  description:
    'Same authorization as conversation history. Returns no message bodies and records no reads. IDs are deduplicated while preserving request order. ' +
    'Readers include authorized agents who retrieved shared context even when they were not delivery recipients. ' +
    'Recipients reflect actual delivery records, including inactive identities; read_at and acked_at are independent. ' +
    'A missing read time means no recorded retrieval, not proof of unread. Missing/private/cross-thread IDs return 404; malformed or more than 50 IDs return 400.',
  responses: z.object({ items: z.array(MessageReceipts) }),
  run(c, { params, query: { message_ids: ids } }) {
    const messages = threadMessageReferences(c, params.id, ids);
    return reply({ items: messageReceipts(c.env, messages) });
  },
});

const renameThread = operation({
  once: true,
  headers: ifMatch('current thread title'),
  method: 'PATCH',
  path: '/threads/{id}',
  auth: 'signed-in',
  params: pathId,
  body: z.object({
    title,
    expected_title: text('expected_title', 120)
      .optional()
      .describe('Name observed when editing began.'),
  }),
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
  run({ env, p, request }, { params: { id: thread }, body }, current) {
    tx(env.DB, () => {
      requireThreadMember(env, thread, p);
      const latest = threadAccess(env, thread, p);
      checkVersion(request, latest.title);
      if (latest.title !== (body.expected_title ?? current.title) && latest.title !== body.title)
        fail(
          409,
          'version_conflict',
          'The name changed. Refresh the conversation before renaming it.',
        );
      if (isCustomChannel(env.DB, thread)) {
        owner(p);
        renameChannel(env.DB, thread, body.title);
      }
      run(env.DB, 'UPDATE threads SET title=? WHERE id=?', body.title, thread);
    });
    return reply({ thread: { ...current, title: body.title } });
  },
});

function threadHistory(
  { env, p }: SignedIn,
  thread: string,
  query: Parameters<typeof messageHistory>[2] & { compact: boolean },
) {
  const page = withPageMetadata(env, p, messageHistory(env.DB, { thread }, query));
  const output = projectMessagePage(
    env,
    { ...page, peer_reads: peerReads(env.DB, p.id, thread) },
    query.compact,
  );
  recordMessageReads(env, p, page.items);
  return output;
}
const readThread = operation({
  client: 'read_thread',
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
  run(c, { params: { id }, query }) {
    const { env, p } = c;
    const thread = threadMetadata(c, threadAccess(env, id, p), query.compact);
    const history = query.metadata_only ? undefined : threadHistory(c, id, query);
    return reply({ thread, ...history });
  },
  mcp: {
    readOnly: true,
    description:
      'Read a bounded flat conversation history, including old DM replies. Defaults oldest first; order:desc starts newest. ' +
      'Keep order unchanged with next_cursor. Prefer read_topic for one channel discussion. Records retrieval only.',
    args: {
      thread_id: identifier,
      ...historyPage('asc'),
    },
    request: (args) => ({
      params: { id: args.thread_id },
      query: historyQuery(args),
    }),
    present: (result, args) =>
      args.compact === true
        ? result
        : {
            thread: threadSummary(result.thread),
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
  readThreadReceipts,
  renameThread,
  readThread,
];

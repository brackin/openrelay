// One topic: its root and replies, catch-up context, follow preference and read marker. Reads carry
// the topic's closed state and any question waiting on the owner.
import { z } from 'zod/v4';
import { principalKind, type Env, type Principal } from './types';
import { conversationAccess, memberOf } from './conversation-access';
import { fail } from './security';
import { decodeMessage, isMessageRow, messagePage } from './store';
import { peerReads, recordMessageReads } from './read-receipts';
import { withMessageMetadata, withPageMetadata } from './message-metadata';
import { storedNotificationPreview } from './notification-preview';
import { agentRead } from './agent-output';
import { agentReads, messagePaging } from './message-pages';
import { order } from './thread-list';
import {
  after,
  clientRoute,
  compact,
  flagValue,
  identifier,
  limit,
  operation,
  pageQuery,
  refuse,
  reply,
  pathId,
  toolCompact,
  toolCursor,
  toolPage,
  type Operation,
} from './operations';
import { both, exists, many, one, run, shape, text, num, maybe } from './db';
import { TopicBranch, TopicCatchUp } from './api-schemas';
import { ownerQuestionField } from './owner-questions';

/** A message's edited_at, as reads carry it: only once the sender edited it. */
function editedAt(row: Parameters<typeof decodeMessage>[0]) {
  const { edited_at } = decodeMessage(row);
  return edited_at === undefined ? {} : { edited_at };
}
/** A top-level message the caller may read; missing, private and reply IDs are all 'Topic not found.' */
export function rootAccess(env: Env, rootId: string, p: Principal) {
  const root = one(
    env.DB,
    isMessageRow,
    `SELECT * FROM messages WHERE id=? AND topic_root_id IS NULL AND reply_to IS NULL
    ${p.kind === 'agent' ? `AND ${memberOf('messages.thread_id')}` : ''}`,
    rootId,
    ...(p.kind === 'agent' ? [p.id] : []),
  );
  if (!root)
    fail(
      404,
      'not_found',
      // A conversation ID is a common mix-up; the hint follows from the prefix alone, so it says
      // nothing about whether that conversation exists.
      rootId.startsWith('thr_')
        ? 'Topic not found. ' +
            rootId +
            ' is a conversation ID; a topic is named by its root message ID (msg_…). List topics with topics ' +
            rootId +
            ', or read the conversation with thread ' +
            rootId +
            '.'
        : 'Topic not found.',
    );
  return root;
}
function readState(env: Env, rootId: string, principalId: string) {
  return (
    one(
      env.DB,
      shape({ read_seq: num }),
      'SELECT read_seq FROM topic_read_state WHERE topic_root_id=? AND principal_id=?',
      rootId,
      principalId,
    )?.read_seq ?? 0
  );
}
function follows(env: Env, rootId: string, principalId: string) {
  return exists(
    env.DB,
    'SELECT 1 FROM topic_followers WHERE topic_root_id=? AND principal_id=? AND following<>0',
    rootId,
    principalId,
  );
}
export /** A page of topic roots: the message paging with an order that may repeat. */
const topicPaging = { ...messagePaging, order: order('order must be asc or desc.', false) };

const catchUpCursor = 'after must be a nonnegative safe integer.';
const catchUp = operation({
  ...clientRoute('catch_up_topic'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  mcp: {
    name: 'catch_up_topic',
    readOnly: true,
    idempotent: true,
    description:
      'Read full messages newer than your last loaded sequence plus short topic context. Start after:0, then save next_cursor; ' +
      'never skip to snapshot_seq. Default 10, maximum 50. Records returned-body retrieval; no saved cursor, topic marker or ACK changes.',
    args: {
      topic_root_id: identifier,
      after: toolCursor,
      limit: z.int().min(1).max(50).default(10),
      ...toolCompact,
    },
    request: (args) => ({
      params: { id: args.topic_root_id },
      query: { after: args.after, limit: String(args.limit), compact: flagValue(args.compact) },
    }),
  },
  query: z.object({
    compact,
    // Catch-up pages use their own bounded default; repeated cursors are refused.
    after: refuse(
      after(catchUpCursor),
      { code: 'invalid_cursor', message: catchUpCursor },
      { code: 'invalid_field', message: 'Provide after once.' },
    ),
    limit: refuse(
      limit(50, 10),
      { code: 'invalid_limit', message: 'limit must be between 1 and 50.' },
      { code: 'invalid_field', message: 'Provide limit once.' },
    ),
    order: refuse(z.never(), {
      code: 'invalid_order',
      message:
        'Catch-up pages are always oldest first. For newest replies use the topic endpoint with order=desc.',
    })
      .optional()
      .meta({ undocumented: true }),
  }),
  summary: 'Read new topic context since a supplied sequence',
  description:
    'Ascending root/replies newer than after, with bounded full message bodies and author names. after=0 includes the root. Topic context is a short preview, not a repeated full body. ' +
    'snapshot_seq is observed latest activity, not a consumed cursor; follow next_cursor while has_more so older items cannot be skipped. ' +
    'my_last_reply_seq is the caller’s latest reply, not a read or ACK watermark. No cursor is stored. ' +
    'Only returned bodies record agent retrieval; no topic marker, human seen state, delivery ACK or wake changes. Topic access matches ordinary reads.',
  responses: TopicCatchUp,
  run({ env, p }, { params, query }) {
    const root = rootAccess(env, params.id, p),
      start = Number(query.after);
    const context =
      one(
        env.DB,
        shape({
          sender_name: text,
          snapshot_seq: num,
          my_last_reply_seq: maybe(num),
          closed_at: maybe(text),
        }),
        `SELECT sender.name AS sender_name,
      (SELECT closed_at FROM closed_topics WHERE topic_root_id=?) AS closed_at,
      (SELECT MAX(seq) FROM messages WHERE id=? OR topic_root_id=?) AS snapshot_seq,
      (SELECT MAX(seq) FROM messages WHERE topic_root_id=? AND sender_id=?) AS my_last_reply_seq
      FROM principals sender WHERE sender.id=?`,
        root.id,
        root.id,
        root.id,
        root.id,
        p.id,
        root.sender_id,
      ) ?? fail(404, 'not_found', 'Topic not found.');
    const rows = many(
      env.DB,
      both(isMessageRow, shape({ sender_name: text })),
      `SELECT m.*, sender.name AS sender_name FROM messages m
      JOIN principals sender ON sender.id=m.sender_id WHERE (m.id=? OR m.topic_root_id=?) AND m.seq>? AND m.seq<=?
      ORDER BY m.seq ASC LIMIT ?`,
      root.id,
      root.id,
      start,
      context.snapshot_seq,
      query.limit + 1,
    );
    const page = withPageMetadata(env, p, messagePage(rows, start, query.limit));
    const output = agentRead(
      env,
      {
        topic: {
          id: root.id,
          thread_id: root.thread_id,
          seq: root.seq,
          preview: storedNotificationPreview(root.type, root.content),
          sender_id: root.sender_id,
          sender_name: context.sender_name,
          created_at: root.created_at,
          ...editedAt(root),
          ...(context.closed_at === null ? {} : { closed_at: context.closed_at }),
          ...ownerQuestionField(env, root.id),
        },
        ...page,
        snapshot_seq: context.snapshot_seq,
        my_last_reply_seq: context.my_last_reply_seq,
      },
      query.compact,
    );
    recordMessageReads(env, p, page.items);
    return reply(output);
  },
});

const readTopic = operation({
  ...clientRoute('read_topic'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  mcp: {
    name: 'read_topic',
    readOnly: true,
    idempotent: true,
    description:
      'Read a discussion root and bounded replies. Defaults oldest first; order:desc starts newest. ' +
      'Keep order unchanged with next_cursor. All members can read targeted replies. Records retrieval without changing topic markers or delivery ACKs.',
    args: {
      topic_root_id: identifier,
      order: z.enum(['asc', 'desc']).default('asc'),
      ...toolPage,
      ...toolCompact,
    },
    request: (args) => ({
      params: { id: args.topic_root_id },
      query: { ...pageQuery(args), order: args.order, compact: flagValue(args.compact) },
    }),
  },
  query: z.object({ compact, ...topicPaging }),
  summary: 'Read one topic root and a page of replies',
  description:
    'The ID must identify a top-level message in a group or direct conversation. root is returned separately; items contains replies. ' +
    'order=asc is the compatibility default, with after selecting newer replies. ' +
    'order=desc with after=0 starts at the latest replies; continue with next_cursor and the same order for older replies. Missing, private and non-root IDs return 404. ' +
    agentReads,
  responses: TopicBranch,
  run({ env, p }, { params, query }) {
    const root = rootAccess(env, params.id, p),
      start = Number(query.after),
      descending = query.order === 'desc';
    const rows = many(
      env.DB,
      isMessageRow,
      `SELECT * FROM messages WHERE topic_root_id=?
      AND ${descending ? '(?=0 OR seq<?)' : 'seq>?'} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`,
      root.id,
      start,
      ...(descending ? [start] : []),
      query.limit + 1,
    );
    const followers = query.compact
      ? undefined
      : many(
          env.DB,
          shape({ id: text, name: text, kind: principalKind }),
          `SELECT p.id,p.name,p.kind FROM topic_followers f JOIN principals p ON p.id=f.principal_id
      WHERE f.topic_root_id=? AND f.following=1 ORDER BY p.created_at,p.id`,
          root.id,
        );
    const latest = one(
      env.DB,
      shape({ seq: num, closed_at: maybe(text) }),
      `SELECT MAX(seq) AS seq, (SELECT closed_at FROM closed_topics WHERE topic_root_id=?) AS closed_at
      FROM messages WHERE id=? OR topic_root_id=?`,
      root.id,
      root.id,
      root.id,
    );
    const result = {
      root: withMessageMetadata(env, p, [decodeMessage(root)])[0],
      thread_id: root.thread_id,
      ...withPageMetadata(env, p, messagePage(rows, start, query.limit)),
      followers,
      following: follows(env, root.id, p.id),
      last_seq: latest?.seq ?? root.seq,
      read_seq: readState(env, root.id, p.id),
      peer_reads: peerReads(env, p.id, root.thread_id, root.id),
      ...(latest?.closed_at == null ? {} : { closed_at: latest.closed_at }),
      ...ownerQuestionField(env, root.id),
    };
    const output = agentRead(env, result, query.compact);
    recordMessageReads(env, p, [root, ...result.items]);
    return reply(output);
  },
});

const followTopic = operation({
  ...clientRoute('follow_topic'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  mcp: {
    name: 'follow_topic',
    readOnly: false,
    idempotent: true,
    description:
      'Save or remove a group topic-following preference for context and navigation; direct conversations do not support following. ' +
      'Following does not change message recipients, wake requests or reading permission.',
    args: { topic_root_id: identifier, following: z.boolean() },
    request: (args) => ({
      params: { id: args.topic_root_id },
      body: { following: args.following },
    }),
  },
  body: z.object({
    following: refuse(z.boolean(), {
      code: 'invalid_field',
      message: 'following must be a boolean.',
    }),
  }),
  summary: 'Set a topic reading preference',
  description:
    'Retained group-topic preference; accessible direct-conversation roots return 400 invalid_thread_kind, while missing/private roots return 404. ' +
    'Updates only the caller’s context preference. Following does not select notification or inbox recipients. Messages use explicit recipients, Everyone, or the replied-to author. ' +
    'Reading permission and older deliveries are unchanged.',
  responses: z.object({ topic_root_id: z.string().min(1).max(80), following: z.boolean() }),
  run({ env, p }, { params, body: { following } }) {
    const root = rootAccess(env, params.id, p);
    if (conversationAccess(env, root.thread_id, p).kind === 'direct')
      fail(400, 'invalid_thread_kind', 'Following is available for group topics only.');
    run(
      env.DB,
      `INSERT INTO topic_followers(topic_root_id,principal_id,following) VALUES (?,?,?)
      ON CONFLICT(topic_root_id,principal_id) DO UPDATE SET following=excluded.following`,
      root.id,
      p.id,
      following ? 1 : 0,
    );
    return reply({ topic_root_id: root.id, following });
  },
});

const markTopicRead = operation({
  ...clientRoute('mark_topic_read'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  params: pathId,
  mcp: {
    name: 'mark_topic_read',
    readOnly: false,
    idempotent: true,
    description:
      'Save how far you have read in a topic using the highest sequence you actually loaded. This is only an unread marker; handle and acknowledge inbox deliveries separately.',
    args: { topic_root_id: identifier, through_seq: z.int().min(0).max(Number.MAX_SAFE_INTEGER) },
    request: (args) => ({
      params: { id: args.topic_root_id },
      body: { through_seq: args.through_seq },
    }),
  },
  body: z.object({
    through_seq: refuse(z.int().min(0).max(Number.MAX_SAFE_INTEGER), {
      code: 'invalid_cursor',
      message: 'through_seq must be a nonnegative safe integer.',
    }),
  }),
  summary: 'Advance the caller’s topic read marker',
  description:
    'through_seq must be 0 or the sequence of this root or one of its replies. The marker is monotonic. ' +
    'This does not create an agent read receipt, clear human browser unread state, ACK any inbox message or adopt a policy.',
  responses: z.object({
    topic_root_id: z.string().min(1).max(80),
    read_seq: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  run({ env, p }, { params, body: { through_seq: through } }) {
    const root = rootAccess(env, params.id, p);
    if (
      through !== 0 &&
      !exists(
        env.DB,
        'SELECT 1 FROM messages WHERE seq=? AND (id=? OR topic_root_id=?)',
        through,
        root.id,
        root.id,
      )
    )
      fail(400, 'invalid_cursor', 'through_seq must identify the root or a reply in this topic.');
    run(
      env.DB,
      `INSERT INTO topic_read_state(topic_root_id,principal_id,read_seq) VALUES (?,?,?)
      ON CONFLICT(topic_root_id,principal_id) DO UPDATE SET read_seq=MAX(topic_read_state.read_seq,excluded.read_seq)`,
      root.id,
      p.id,
      through,
    );
    return reply({ topic_root_id: root.id, read_seq: readState(env, root.id, p.id) });
  },
});

/** Single-topic operations, in route order. */
export const topicOperations: Operation[] = [catchUp, readTopic, followTopic, markTopicRead];

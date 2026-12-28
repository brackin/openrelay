// Browser change polling and human seen/unread state: /browser/changes, /unread, /read.
import * as z from 'zod/v4';
import { fail } from '../security';
import { taskChangeToken } from '../tasks/task-records';
import {
  type Db,
  exists,
  count,
  lastSummary,
  many,
  maybe,
  num,
  one,
  rows,
  run,
  shape,
  text,
} from '../db';
import {
  documented,
  operation,
  parse,
  provideOnce,
  refuse,
  reply,
  type Operation,
  type SignedIn,
} from '../operations';
import { unreadRange } from './unread-range';
import { messageId, messageIdList, messageIdsDocs } from './read-receipts';
import { decimal, id, Ok, Thread, ThreadPage, TopicPage, TopicBranch } from '../api-schemas';
import { findRoot, findThread, threadMetadata } from '../conversations/conversation-access';
import { teamEnrollmentPending, TEAM_THREAD_ID } from '../conversations/channels';
import { listTopics } from '../conversations/team';
import { threadHistory } from '../conversations/thread-routes';
import { topicPage } from '../conversations/topics';
import { BrowserUnreadConversation } from '../status-schemas';

const listRefusal = {
  code: 'invalid_field',
  message: 'message_ids must contain 1–100 message IDs.',
};
/** 1–100 message IDs, without duplicates. */
const shownIds = refuse(
  z
    .array(messageId)
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)]),
  listRefusal,
);
/** An opened topic: its replies are seen through a sequence. */
const openedTopic = refuse(
  z.object({
    message_ids: z.undefined().optional(),
    topic_id: messageId,
    through_seq: z.int().min(1),
  }),
  { code: 'invalid_field', message: 'Provide a topic_id and positive safe through_seq.' },
);
const changeCursor = decimal.describe(
  'Opaque change cursor; compare for equality rather than interpreting it as a count.',
);
const readCursor =
  'CAST(COALESCE((SELECT MAX(rowid) FROM browser_message_reads WHERE principal_id=?),0) AS TEXT)';
const isUnread = `m.sender_id<>? AND NOT EXISTS(
  SELECT 1 FROM browser_message_reads r WHERE r.message_seq=m.seq AND r.principal_id=?)`;

// A hint can save the second round trip for an already open chat. Never enroll
// Team or make a stale selection fail the counter read. The usual page routes
// handle changes of membership, missing views and pagination beyond this batch.
const sequence = decimal.refine((value) => Number.isSafeInteger(Number(value)));
const viewHint = z.object({
  messages: decimal,
  memberships: decimal,
  thread_id: id,
  after: sequence,
  topic_id: id.optional(),
  reply_after: sequence.optional(),
});
function changedView(
  { request, env }: SignedIn,
  changed: { messages: string; memberships: string },
) {
  const hint = request.headers.get('X-OpenRelay-Transcript');
  if (hint === null || hint.length > 1024) return;
  const parsed = viewHint.safeParse(Object.fromEntries(new URLSearchParams(hint)));
  if (!parsed.success) return;
  const view = parsed.data;
  if (changed.messages === view.messages || changed.memberships !== view.memberships) return;
  if ((view.topic_id === undefined) !== (view.reply_after === undefined)) return;
  if (view.thread_id === TEAM_THREAD_ID && teamEnrollmentPending(env)) return;
  return view;
}
function activeTranscript(c: SignedIn, changed: { messages: string; memberships: string }) {
  const view = changedView(c, changed);
  if (!view) return;
  const { env, p } = c;
  const team = view.thread_id === TEAM_THREAD_ID;
  const thread = findThread(env, view.thread_id, p);
  if (!thread) return;
  const query = { after: view.after, order: 'asc', limit: 30, compact: false } as const;
  let branch;
  if (view.topic_id !== undefined && view.reply_after !== undefined) {
    const root = findRoot(env, view.topic_id, p);
    if (root?.thread_id !== thread.id) return;
    branch = topicPage(c, root, { ...query, after: view.reply_after });
  }
  if (thread.kind === 'direct')
    return {
      feed: { thread: threadMetadata(c, thread, false), ...threadHistory(c, thread.id, query) },
      branch,
    };
  const topics = listTopics(c, thread.id, query);
  return { feed: team ? { thread: threadMetadata(c, thread, false), topics } : topics, branch };
}

const changes = operation({
  method: 'GET',
  path: '/browser/changes',
  auth: 'browser',
  summary: 'Check browser-visible changes and optionally refresh the open chat',
  headers: {
    'X-OpenRelay-Transcript': {
      schema: z.string().max(1024),
      description:
        'Optional URL-encoded fields: prior messages and memberships cursors, thread_id and after, plus topic_id and reply_after for an open topic. On a message change, transcript may include the first ascending page for each (up to 30 items per page). If omitted, use the normal page routes.',
    },
  },
  description:
    'Valid owner/human browser session cookie only. Any Authorization header is refused, including a bearer session token. ' +
    'Anonymous/invalid credentials return 401; agent/access-key requests or a supplied mismatched Origin return 403. ' +
    'GET may omit Origin. Except for the opaque closed_topics and tasks values, change cursors are decimal strings; ' +
    'the thread cursor changes on conversation creation, rename and deletion. The membership revision advances on joins and departures. The message/read/owner-question/edit cursors come from maximum message sequence/agent-read row/owner-question row/message edit row, or 0 for empty state; working_statuses advances on agent working-status changes, native turn renewals and first delivery acknowledgments. ' +
    'tasks covers readable task revisions and permissions; ' +
    'compare it for equality, never numerically. browser_reads tracks only this human identity’s saved seen-message rows. ' +
    'reactions tracks the append-only reaction event sequence: additions and removals advance it, including removal of the last reaction; ' +
    'idempotent retries do not. edits tracks the append-only message edit history: each edit that changes a message advances it. ' +
    'This endpoint creates no membership, activity or read record and invokes no model. ' +
    'Visible browser clients compare cursors, fetch bounded changed views, back off on failures and retain a fallback refresh; ' +
    'this is polling, not a stream or an agent wake trigger.',
  responses: z.object({
    transcript: z
      .object({
        feed: z.union([z.object({ thread: Thread, topics: TopicPage }), ThreadPage, TopicPage]),
        branch: TopicBranch.optional(),
      })
      .optional(),
    messages: changeCursor,
    reads: changeCursor,
    threads: changeCursor,
    memberships: changeCursor,
    browser_reads: changeCursor,
    reactions: changeCursor,
    working_statuses: changeCursor.describe(
      'Advances when an agent sets or clears what it says it is doing, renews or releases a working lease, or acknowledges a delivery; read /browser/working again.',
    ),
    owner_questions: changeCursor.describe(
      'Advances when someone asks the owner a question about a topic, replaces one or resolves one; read /owner-questions again.',
    ),
    edits: changeCursor.describe(
      'Advances when a sender edits a message; read /browser/edits after the last value you applied.',
    ),
    closed_topics: z
      .string()
      .describe(
        'Opaque equality-only value that changes when the owner closes or reopens a thread; read topic status again.',
      ),
    tasks: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .min(64)
      .max(64)
      .describe(
        'Opaque equality-only token for currently readable task revisions and access. No bodies, sequence or read markers.',
      ),
  }),
  run(c) {
    const { env, p } = c;
    const changed = changeSummary(env.DB, p.id);
    return reply({
      ...changed,
      tasks: taskChangeToken(env.DB, p.id),
      transcript: activeTranscript(c, changed),
    });
  },
});

// Keep the counters in one snapshot and skip the closed_topics scan on idle polls.
// Cast in SQL so counters remain exact beyond JavaScript's safe integers.
const changeSummary = lastSummary((db: Db, viewer: string) => {
  const migrated = exists(
    db,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='discovery_version'",
  );
  return (
    one(
      db,
      shape({
        messages: text,
        reads: text,
        threads: text,
        memberships: text,
        browser_reads: text,
        reactions: text,
        working_statuses: text,
        owner_questions: text,
        edits: text,
        closed_topics: text,
      }),
      `SELECT
      CAST(COALESCE((SELECT MAX(seq) FROM messages),0) AS TEXT) AS messages,
      CAST(COALESCE((SELECT MAX(rowid) FROM message_reads),0) AS TEXT) AS reads,
      CAST((SELECT revision FROM channel_revision) AS TEXT) AS threads,
      CAST(${migrated ? '(SELECT revision FROM discovery_version)' : 'COALESCE((SELECT MAX(rowid) FROM thread_members),0)'} AS TEXT) AS memberships,
      ${readCursor} AS browser_reads,
      CAST(COALESCE((SELECT MAX(seq) FROM reaction_events),0) AS TEXT) AS reactions,
      CAST((SELECT revision FROM working_revision) AS TEXT) AS working_statuses,
      CAST(COALESCE((SELECT MAX(id) FROM owner_questions),0) AS TEXT) AS owner_questions,
      CAST(COALESCE((SELECT MAX(id) FROM message_edits),0) AS TEXT) AS edits,
      ${migrated ? "(SELECT topics || ':' FROM discovery_version)" : "(SELECT COUNT(*) || ':' || COALESCE(MAX(closed_at),'') FROM closed_topics)"} AS closed_topics`,
      viewer,
    ) ?? fail(503, 'unavailable', 'Conversation changes are temporarily unavailable.')
  );
});

const unreadConversations = lastSummary((db: Db, viewer: string) => {
  const range = unreadRange(db, viewer);
  // Seek directly to a short tail. With old unread gaps the covering index
  // still groups by conversation without sorting the entire workspace.
  const tail = range !== undefined && Number(range.first) > Number(range.latest) * 0.9;
  const conversations = rows(
    db,
    `WITH unread AS (
      SELECT m.thread_id, COUNT(*) AS unread_count, MIN(m.seq) AS first_seq, MAX(m.seq) AS latest_seq FROM messages m ${tail ? 'NOT INDEXED' : ''}
      WHERE ${tail ? 'm.seq>=? AND' : ''} ${isUnread}
      GROUP BY m.thread_id)
      SELECT u.thread_id,u.unread_count,m.id AS first_unread_message_id,
        COALESCE(m.topic_root_id,m.id) AS first_unread_topic_id,m.seq AS first_unread_seq,u.latest_seq AS latest_unread_seq
      FROM unread u JOIN messages m ON m.seq=u.first_seq ORDER BY u.first_seq,u.thread_id`,
    ...(tail ? [range.first] : []),
    viewer,
    viewer,
  );
  range?.remember(conversations[0]?.first_unread_seq);
  return conversations;
});
const unread = operation({
  method: 'GET',
  path: '/browser/unread',
  auth: 'browser',
  query: z.object({
    message_ids: messageIdList(100, listRefusal, provideOnce('message_ids'))
      .optional()
      .describe(
        'Optional comma-separated IDs, supplied once. Returns the unread subset in requested order, deduplicated.',
      ),
  }),
  summary: 'Read this human’s unread conversation summaries',
  description:
    'Owner/human browser session only; access-key and bearer-session requests are refused. GET may omit Origin; ' +
    'a supplied mismatched Origin returns 403. Lists only conversations with unread messages from other senders, including replies, ordered by first_unread_seq then thread_id. ' +
    'first_unread_topic_id identifies the root of the first unread message (itself for a root). latest_unread_seq is the newest unread sequence from another sender, including hidden replies; ' +
    'channel activity dots compare it with this browser identity’s saved channel-open watermark without marking those replies seen. ' +
    'Optional 1–100 message_ids adds unread_message_ids without returning message bodies or recording reads. ' +
    'Malformed/oversized lists return 400; any missing ID returns 404 without partial data. Stored human seen state is separate from agent receipts, topic markers and delivery ACKs; ' +
    'no historical state is inferred from them.',
  responses: z.object({
    conversations: z.array(BrowserUnreadConversation),
    unread_message_ids: z.array(id).optional(),
  }),
  run({ env, p }, { query: { message_ids: ids } }) {
    if (!ids) return reply({ conversations: unreadConversations(env.DB, p.id) });
    // Resolve the whole batch once in request order. Keep seen and own rows for
    // the existence check, then return only the unread IDs.
    const messages = many(
      env.DB,
      shape({ id: text, unread: num }),
      `SELECT m.id, ${isUnread} AS unread FROM json_each(?) j
       CROSS JOIN messages m ON m.id=j.value ORDER BY j.key`,
      p.id,
      p.id,
      JSON.stringify(ids),
    );
    if (messages.length !== ids.length) fail(404, 'not_found', 'Message not found.');
    return reply({
      conversations: unreadConversations(env.DB, p.id),
      unread_message_ids: messages.filter((row) => row.unread).map((row) => row.id),
    });
  },
});
const markSeen = operation({
  method: 'POST',
  path: '/browser/read',
  auth: 'browser',
  origin: true,
  // Any topic_id selects the opened-topic form, so both forms are checked in run().
  body: z
    .object({
      message_ids: documented(messageIdsDocs(100)),
      topic_id: documented({ undocumented: true }),
      through_seq: documented({ undocumented: true }),
    })
    .meta({ required: ['message_ids'] }),
  summary: 'Save messages actually shown to this human',
  description:
    'Owner/human browser session only with same-origin Origin. Accepts 1–100 valid message IDs and validates the whole batch before saving; ' +
    'missing IDs return 404, malformed/oversized lists return 400. Idempotent and scoped to the signed-in human; ' +
    'own messages are excluded. Browsers should submit only messages actually visible to the user, not every fetched item or a blanket sequence cursor. ' +
    'This does not create agent read receipts, acknowledge deliveries, change an agent’s topic marker, or invoke a model.',
  responses: Ok,
  run({ env, p }, { body }) {
    if (body.topic_id !== undefined) {
      const topic = parse(openedTopic, body);
      const root = one(
        env.DB,
        shape({ topic_root_id: maybe(text) }),
        'SELECT topic_root_id FROM messages WHERE id=?',
        topic.topic_id,
      );
      if (root?.topic_root_id !== null) fail(404, 'not_found', 'Topic not found.');
      // Opening one topic clears its reply snapshot, never other topics or later arrivals.
      // The root can be a collapsed, offscreen preview; it is seen only when actually shown.
      // The last full unread summary proves earlier replies were seen or self-sent.
      run(
        env.DB,
        `INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
        SELECT seq,? FROM messages WHERE topic_root_id=? AND seq>=? AND seq<=? AND sender_id<>?`,
        p.id,
        topic.topic_id,
        unreadRange(env.DB, p.id)?.first ?? '0',
        topic.through_seq,
        p.id,
      );
    } else {
      const ids = parse(shownIds, body.message_ids);
      const list = JSON.stringify(ids);
      const selected = 'id IN (SELECT value FROM json_each(?))';
      // Reject the entire batch before recording any human seen state.
      if (
        count(env.DB, `SELECT COUNT(*) AS n FROM messages WHERE ${selected}`, list) !== ids.length
      )
        fail(404, 'not_found', 'Message not found.');
      run(
        env.DB,
        `INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
        SELECT seq,? FROM messages WHERE ${selected} AND sender_id<>?`,
        p.id,
        list,
        p.id,
      );
    }
    const saved = one(env.DB, shape({ cursor: text }), `SELECT ${readCursor} AS cursor`, p.id);
    return reply({ ok: true as const }, 200, {
      'X-OpenRelay-Browser-Reads': saved?.cursor ?? '0',
    });
  },
});
/** Browser state operations, routed before shared-channel enrollment. */
export const browserReadOperations: Operation[] = [changes, unread, markSeen];

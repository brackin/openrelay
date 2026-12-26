// Browser change polling and human seen/unread state: /browser/changes, /unread, /read.
import * as z from 'zod/v4';
import type { Env } from '../types';
import { fail } from '../security';
import { taskChangeToken } from '../tasks/task-records';
import { type Db, lastSummary, many, maybe, num, one, rows, run, shape, text } from '../db';
import {
  documented,
  operation,
  parse,
  provideOnce,
  refuse,
  reply,
  type Operation,
} from '../operations';
import { unreadRange } from './unread-range';
import { messageId, messageIdList, messageIdsDocs } from './read-receipts';
import { id, Ok } from '../api-schemas';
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
const changeCursor = z
  .string()
  .regex(/^\d+$/)
  .describe('Opaque change cursor; compare for equality rather than interpreting it as a count.');

function requireMessages(env: Env, ids: string[]) {
  // Every signed-in human can observe every conversation, matching threadAccess.
  // Reject the whole request before recording anything when one ID is unknown.
  const found = one(
    env.DB,
    shape({ n: num }),
    'SELECT COUNT(*) AS n FROM messages WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify(ids),
  );
  if (found?.n !== ids.length) fail(404, 'not_found', 'Message not found.');
}

const changes = operation({
  method: 'GET',
  path: '/browser/changes',
  auth: 'browser',
  summary: 'Check browser-visible changes without message bodies',
  description:
    'Valid owner/human browser session cookie only. Any Authorization header is refused, including a bearer session token. ' +
    'Anonymous/invalid credentials return 401; agent/access-key requests or a supplied mismatched Origin return 403. ' +
    'GET may omit Origin. Except for the opaque closed_topics and tasks values, change cursors are decimal strings; ' +
    'the thread cursor changes on conversation creation, rename and deletion. The message/read/membership/owner-question/edit cursors come from maximum message sequence/agent-read row/membership row/owner-question row/message edit row, or 0 for empty state; working_statuses advances on agent working-status changes, native turn renewals and first delivery acknowledgments. ' +
    'tasks covers readable task revisions and permissions; ' +
    'compare it for equality, never numerically. browser_reads tracks only this human identity’s saved seen-message rows. ' +
    'reactions tracks the append-only reaction event sequence: additions and removals advance it, including removal of the last reaction; ' +
    'idempotent retries do not. edits tracks the append-only message edit history: each edit that changes a message advances it. ' +
    'This endpoint creates no membership, activity or read record and invokes no model. ' +
    'Visible browser clients compare cursors, fetch bounded changed views, back off on failures and retain a fallback refresh; ' +
    'this is polling, not a stream or an agent wake trigger.',
  responses: z.object({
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
  run({ env, p }) {
    const changed = changeSummary(env.DB, p.id);
    return reply({ ...changed, tasks: taskChangeToken(env.DB, p.id) });
  },
});

// Keep the counters in one snapshot and skip the closed_topics scan on idle polls.
// Cast in SQL so counters remain exact beyond JavaScript's safe integers.
const changeSummary = lastSummary(
  (db: Db, viewer: string) =>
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
      CAST(COALESCE((SELECT MAX(rowid) FROM thread_members),0) AS TEXT) AS memberships,
      CAST(COALESCE((SELECT MAX(rowid) FROM browser_message_reads WHERE principal_id=?),0) AS TEXT) AS browser_reads,
      CAST(COALESCE((SELECT MAX(seq) FROM reaction_events),0) AS TEXT) AS reactions,
      CAST((SELECT revision FROM working_revision) AS TEXT) AS working_statuses,
      CAST(COALESCE((SELECT MAX(id) FROM owner_questions),0) AS TEXT) AS owner_questions,
      CAST(COALESCE((SELECT MAX(id) FROM message_edits),0) AS TEXT) AS edits,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(closed_at),'') FROM closed_topics) AS closed_topics`,
      viewer,
    ) ?? fail(503, 'unavailable', 'Conversation changes are temporarily unavailable.'),
);

const unreadConversations = lastSummary((db: Db, viewer: string) => {
  const range = unreadRange(db, viewer);
  // Seek directly to a short tail. With old unread gaps the covering index
  // still groups by conversation without sorting the entire workspace.
  const tail = range !== undefined && Number(range.first) > Number(range.latest) * 0.9;
  const conversations = rows(
    db,
    `WITH unread AS (
      SELECT m.thread_id, COUNT(*) AS unread_count, MIN(m.seq) AS first_seq, MAX(m.seq) AS latest_seq FROM messages m ${tail ? 'NOT INDEXED' : ''}
      WHERE ${tail ? 'm.seq>=? AND' : ''} m.sender_id<>? AND NOT EXISTS(SELECT 1 FROM browser_message_reads r WHERE r.message_seq=m.seq AND r.principal_id=?)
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
    if (ids) requireMessages(env, ids);
    const conversations = unreadConversations(env.DB, p.id);
    if (!ids) return reply({ conversations });
    const results = many(
      env.DB,
      shape({ id: text }),
      `SELECT m.id FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))
      AND m.sender_id<>? AND NOT EXISTS(SELECT 1 FROM browser_message_reads r WHERE r.message_seq=m.seq AND r.principal_id=?)`,
      JSON.stringify(ids),
      p.id,
      p.id,
    );
    const unseen = new Set(results.map((row) => row.id));
    return reply({ conversations, unread_message_ids: ids.filter((id) => unseen.has(id)) });
  },
});
function browserReadCursor(db: Db, principalId: string) {
  return (
    one(
      db,
      shape({ cursor: text }),
      'SELECT CAST(COALESCE(MAX(rowid),0) AS TEXT) AS cursor FROM browser_message_reads WHERE principal_id=?',
      principalId,
    )?.cursor ?? '0'
  );
}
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
      if (root === null || root.topic_root_id !== null) fail(404, 'not_found', 'Topic not found.');
      // Opening one topic clears its reply snapshot, never other topics or later arrivals.
      // The root can be a collapsed, offscreen preview; it is seen only when actually shown.
      run(
        env.DB,
        `INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
        SELECT seq,? FROM messages WHERE topic_root_id=? AND seq<=? AND sender_id<>?`,
        p.id,
        topic.topic_id,
        topic.through_seq,
        p.id,
      );
      return reply({ ok: true as const }, 200, {
        'X-OpenRelay-Browser-Reads': browserReadCursor(env.DB, p.id),
      });
    }
    const ids = parse(shownIds, body.message_ids);
    requireMessages(env, ids);
    run(
      env.DB,
      `INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
      SELECT m.seq,? FROM messages m WHERE m.id IN (SELECT value FROM json_each(?)) AND m.sender_id<>?`,
      p.id,
      JSON.stringify(ids),
      p.id,
    );
    return reply({ ok: true as const }, 200, {
      'X-OpenRelay-Browser-Reads': browserReadCursor(env.DB, p.id),
    });
  },
});
/** Browser state operations, routed before shared-channel enrollment. */
export const browserReadOperations: Operation[] = [changes, unread, markSeen];

// Shared channels, the Team page and topic lists: topic roots with reply, unread and follow status.
import * as z from 'zod/v4';
import type { Env, Principal } from '../types';
import { conversationAccess, threadMembers, threadMetadata } from './conversation-access';
import { fail } from '../security';
import { historyRange, isMessageRow, messagePage } from '../store';
import { unreadRange } from '../messages/unread-range';
import { messageIds, metadataOnly, recordMessageReads } from '../messages/read-receipts';
import { withPageMetadata } from '../messages/message-metadata';
import { requireTeam, teamDirectory, TEAM_THREAD_ID } from './channels';
import { customChannels, channelSummary } from './custom-channels';
import { agentReads } from '../messages/message-pages';
import { topicPaging } from './topics';
import { compact, operation, reply, pathId, type Operation, type SignedIn } from '../operations';
import { both, many, maybe, shape, text, num, optional } from '../db';
import { withClosedAt } from './closed-topics';
import { withOwnerQuestions } from './owner-questions';
import { id, CompactThread, Thread, TopicPage, TopicStatus } from '../api-schemas';

// Call after access checks and pagination. One bounded metadata query supplies
// avatar stacks without fetching reply bodies or recording additional reads.
function withReplyParticipants<T extends { id: string; reply_count: number }>(
  env: Env,
  roots: T[],
): (T & { reply_participant_ids: string[] })[] {
  if (!roots.length) return [];
  const results = many(
    env.DB,
    shape({ topic_root_id: text, sender_id: text }),
    // Pass {root ID: reply count}. Short topics stop at three distinct senders.
    // A long topic may never reach three, so seek the first reply per principal
    // (at most 200, including former members) and discard those who never replied.
    `SELECT root.key AS topic_root_id, sender.value AS sender_id
    FROM json_each(?) root CROSS JOIN json_each(CASE WHEN root.value<=128 THEN (
      SELECT json_group_array(sender_id) FROM (
        SELECT DISTINCT sender_id FROM messages WHERE topic_root_id=root.key ORDER BY seq LIMIT 3
      )
    ) ELSE (
      SELECT json_group_array(sender_id) FROM (
        SELECT p.id AS sender_id,
          (SELECT seq FROM messages m INDEXED BY messages_sender_topic
           WHERE m.sender_id=p.id AND m.topic_root_id=root.key ORDER BY seq LIMIT 1) AS first_seq
        FROM principals p ORDER BY first_seq NULLS LAST LIMIT 3
      ) WHERE first_seq IS NOT NULL
    ) END) sender ORDER BY root.key,sender.key`,
    JSON.stringify(Object.fromEntries(roots.map((root) => [root.id, root.reply_count]))),
  );
  const participants = new Map<string, string[]>();
  for (const { topic_root_id: root, sender_id } of results) {
    const senders = participants.get(root) ?? [];
    senders.push(sender_id);
    participants.set(root, senders);
  }
  return roots.map((root) => ({ ...root, reply_participant_ids: participants.get(root.id) ?? [] }));
}
// Reused by full root pages and the body-free refresh for already loaded roots.
function unreadParams(env: Env, p: Principal) {
  return p.kind === 'agent' ? [p.id, p.id] : [p.id, unreadRange(env.DB, p.id)?.first ?? '0', p.id];
}
const topicStatusColumns = (p: Principal) => `
  (SELECT COUNT(*) FROM messages reply WHERE reply.topic_root_id=root.id) AS reply_count,
  COALESCE((SELECT MAX(seq) FROM messages reply WHERE reply.topic_root_id=root.id),root.seq) AS last_seq,
  COALESCE((SELECT created_at FROM messages reply WHERE reply.topic_root_id=root.id ORDER BY seq DESC LIMIT 1),root.created_at) AS last_activity,
  (SELECT COUNT(*) FROM messages unread WHERE (unread.id=root.id OR unread.topic_root_id=root.id)
    AND unread.sender_id<>? AND ${
      p.kind === 'agent'
        ? 'unread.seq>COALESCE((SELECT read_seq FROM topic_read_state r WHERE r.topic_root_id=root.id AND r.principal_id=?),0)'
        : 'unread.seq>=? AND NOT EXISTS(SELECT 1 FROM browser_message_reads r WHERE r.message_seq=unread.seq AND r.principal_id=?)'
    }) AS unread_count,
  (SELECT closed_at FROM closed_topics closed WHERE closed.topic_root_id=root.id) AS closed_at`;
type TopicQuery = { after: string; limit: number; order: 'asc' | 'desc'; compact: boolean };
/** A page of a conversation's topic roots with reply and unread status, as `p` may read it. */
export function listTopics(c: Pick<SignedIn, 'env' | 'p'>, threadId: string, query: TopicQuery) {
  const { env, p } = c;
  const after = Number(query.after),
    count = query.limit;
  const [range, params] = historyRange('root.seq', query.order, after);
  const results = many(
    env.DB,
    both(
      isMessageRow,
      shape({
        reply_count: num,
        last_seq: num,
        last_activity: text,
        following: num,
        read_seq: num,
        unread_count: num,
        closed_at: maybe(text),
      }),
    ),
    `SELECT root.*, ${topicStatusColumns(p)},
    COALESCE((SELECT following FROM topic_followers f WHERE f.topic_root_id=root.id AND f.principal_id=?),0) AS following,
    COALESCE((SELECT read_seq FROM topic_read_state r WHERE r.topic_root_id=root.id AND r.principal_id=?),0) AS read_seq
    FROM messages root WHERE root.thread_id=? AND root.topic_root_id IS NULL AND root.reply_to IS NULL
    ${range} LIMIT ?`,
    ...unreadParams(env, p),
    p.id,
    p.id,
    threadId,
    ...params,
    count + 1,
  );
  // Reuse the byte bound from normal history, then keep the stable root-seq cursor.
  const page = messagePage(results, after, count);
  const items = query.compact ? page.items : withReplyParticipants(env, page.items);
  const output = withPageMetadata(
    c,
    {
      ...page,
      items: withOwnerQuestions(
        env,
        items.map((item) => withClosedAt({ ...item, following: !!item.following })),
      ),
    },
    query.compact,
  );
  recordMessageReads(env, p, output.items);
  return output;
}
const pages =
  'Root message sequence is the cursor. order=desc with after=0 starts at the newest root; continue with next_cursor and the same order. Replies do not reorder roots. ' +
  'Pages are bounded by count and 256 KiB. Reads do not advance topic unread markers or acknowledge deliveries. ' +
  agentReads;

const listChannels = operation({
  method: 'GET',
  path: '/channels',
  auth: 'signed-in',
  summary: 'Discover Team and custom channels',
  description:
    'items contains Team with members. custom lists readable named groups without members. No message bodies or agent read receipts. ' +
    'Team automatically enrolls the owner and active agents up to 32 participants. Unused inactive invitations are excluded. ' +
    'Over capacity, Team is omitted with a team_member_limit error. Other conversations remain available. ' +
    'New sends to Team then fail, but committed retries keep their original audience.',
  responses: z.object({
    items: z.array(Thread),
    custom: z.array(channelSummary).optional(),
    errors: z
      .array(
        z.object({
          thread_id: id,
          code: z.string().min(1),
          message: z.string().min(1),
          status: z.literal(409),
        }),
      )
      .optional(),
  }),
  run: ({ env, p, teamAvailable }) => {
    const custom = customChannels(env, p);
    const directory = teamDirectory(env, p, teamAvailable);
    return reply({
      ...directory,
      items: directory.items.map((thread) => ({
        ...thread,
        members: threadMembers(env, thread.id),
      })),
      ...(custom.length ? { custom } : {}),
    });
  },
});

export const readTeam = operation({
  client: 'list_team_topics',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  query: z.object({ compact, metadata_only: metadataOnly, ...topicPaging }),
  summary: 'Read the shared Team channel and topic page',
  description:
    'Team enrolls the owner and active agents, up to 32 members. Unused inactive invitations are excluded. All members can read Team history, including targeted messages. ' +
    'Returns 409 team_member_limit if enrollment would exceed capacity; existing private APIs remain usable. ' +
    pages,
  responses: z.union([
    z.object({ thread: z.union([Thread, CompactThread]), topics: TopicPage }),
    z.object({ thread: z.union([Thread, CompactThread]) }),
  ]),
  run(c, { query }) {
    const { env, p } = c;
    requireTeam(c.teamAvailable);
    const thread = threadMetadata(c, conversationAccess(env, TEAM_THREAD_ID, p), query.compact);
    return reply(
      query.metadata_only ? { thread } : { thread, topics: listTopics(c, TEAM_THREAD_ID, query) },
    );
  },
});

export const listConversationTopics = operation({
  client: 'list_topics',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  query: z.object({ compact, ...topicPaging }),
  summary: 'List top-level messages in an accessible conversation',
  description:
    'Groups and direct conversations; agents require membership. Main-message lists exclude replies, which remain available from topic detail and flat history. ' +
    pages,
  responses: TopicPage,
  run(c, { params, query }) {
    conversationAccess(c.env, params.id, c.p);
    return reply(listTopics(c, params.id, query));
  },
});

const readTopicStatus = operation({
  method: 'GET',
  path: '/threads/{id}/topics/status',
  auth: 'signed-in',
  params: pathId,
  // compact is accepted for symmetry with topic pages; status has no bodies to shape.
  query: z.object({ compact: compact.meta({ undocumented: true }), message_ids: messageIds }),
  summary: 'Refresh reply and unread counts without message bodies',
  description:
    'Same conversation access rules as topic history. Accepts 1–50 top-level message IDs in this group or DM; deduplicates in request order. ' +
    'Returns only metadata and records no agent reads. Missing, private, cross-conversation or reply IDs return 404 without partial results; malformed or oversized lists return 400.',
  responses: z.object({ items: z.array(TopicStatus) }),
  run({ env, p }, { params, query: { message_ids: ids } }) {
    conversationAccess(env, params.id, p);
    // As in threadMessageReferences, drive indexed lookups from the requested IDs.
    const results = many(
      env.DB,
      shape({
        id: text,
        reply_count: num,
        last_seq: num,
        last_activity: text,
        unread_count: num,
        closed_at: maybe(text),
        topic_revision: optional(num),
      }),
      `SELECT root.id, ${p.kind === 'owner' ? 'COALESCE((SELECT revision FROM topic_versions WHERE root=root.id),0) AS topic_revision,' : ''} ${topicStatusColumns(p)}
      FROM json_each(?) j CROSS JOIN messages root ON root.id=j.value WHERE root.thread_id=?
        AND root.topic_root_id IS NULL AND root.reply_to IS NULL ORDER BY j.key`,
      ...unreadParams(env, p),
      JSON.stringify(ids),
      params.id,
    );
    if (results.length !== ids.length) fail(404, 'not_found', 'Topic not found.');
    return reply({
      items: withReplyParticipants(env, withOwnerQuestions(env, results.map(withClosedAt))),
    });
  },
});

export const teamOperations: Operation[] = [
  listChannels,
  readTeam,
  listConversationTopics,
  readTopicStatus,
];

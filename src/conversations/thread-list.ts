// Conversation lists, sorted by creation or latest activity, and the compact summaries MCP returns.
import * as z from 'zod/v4';
import { fail, requireBrowserSession } from '../security';
import { memberOf, viewerTitle } from './conversation-access';
import { messagePaging } from '../messages/message-pages';
import {
  flag,
  limit,
  operation,
  pageQuery,
  parse,
  refuse,
  reply,
  sortOrder,
  toolCursor,
  toolPage,
} from '../operations';
import {
  one,
  decode,
  literal,
  many,
  maybe,
  num,
  parseJsonColumn,
  record,
  shape,
  text as column,
} from '../db';
import { CompactThread, participant, Thread, threadKind } from '../api-schemas';

/** `asc` or `desc`, refused with `message` when repeated or invalid. */
export const order = (message: string, once = true) => {
  const refusal = { code: 'invalid_order', message };
  return refuse(z.enum(sortOrder.options), refusal, once ? refusal : undefined).default('asc');
};

// MCP summaries: compact membership, with a description only when there is one.
type Member = { id: string; name: string; kind: string; description?: string | undefined };
export const principalSummary = ({ id, name, kind, description = '' }: Member) => ({
  id,
  name,
  kind,
  ...(description ? { description } : {}),
});
type Conversation = {
  id: string;
  title: string;
  kind: string;
  message_count?: number | undefined;
  last_message_seq?: number | null | undefined;
  members?: Member[];
  participants?: Member[];
};
export const threadSummary = (thread: Conversation) => ({
  id: thread.id,
  title: thread.title,
  kind: thread.kind,
  ...(thread.message_count !== undefined ? { message_count: thread.message_count } : {}),
  ...(thread.last_message_seq !== undefined ? { last_message_seq: thread.last_message_seq } : {}),
  members: (thread.members ?? thread.participants ?? []).map(principalSummary),
});
const isThreadPageRow = shape({
  cursor: (value: unknown) => num(value) || column(value),
  id: column,
  title: column,
  kind: literal(...threadKind.options),
  participants: column,
  last_message: maybe(column),
});
const isParticipant = shape({ id: column, name: column, kind: column });
/** The participants a thread page row lists as JSON. */
function participantsOf(stored: string) {
  const value = parseJsonColumn(stored);
  if (!Array.isArray(value)) throw new TypeError('Stored participants are not a list.');
  return value.map((item: unknown) => decode(isParticipant, record(item) ? item : {}));
}
/** How a thread page continues: the cursor each row carries, the rows after the request's cursor, and the order. */
type ThreadPaging = {
  cursor: string;
  boundary: string;
  values: (string | number)[];
  orderBy: string;
  /** The cursor an empty page returns. */
  start: string;
};
const threadSort = z.enum(['created', 'activity']);
function pageSource(paging: ThreadPaging, sort: z.output<typeof threadSort>, agent: boolean) {
  const page = `FROM threads t WHERE ${paging.boundary} ${agent ? `AND ${memberOf('t.id')}` : ''}
    ORDER BY ${paging.orderBy} LIMIT ?`;
  // Creation order already follows rowid. Activity sorting can visit every conversation.
  // Pick the visible page first, then expand and order just those summaries.
  if (sort === 'created') return page;
  return `FROM threads t WHERE t.rowid IN (SELECT t.rowid ${page}) ORDER BY ${paging.orderBy}`;
}
// Created sorting keeps the established thread-row cursor.
function createdPaging(after: string, descending: boolean): ThreadPaging {
  const row = Number(parse(messagePaging.after, after));
  return {
    cursor: 't.rowid',
    boundary: descending ? (row ? 't.rowid<?' : '1=1') : 't.rowid>?',
    values: descending && !row ? [] : [row],
    orderBy: `t.rowid ${descending ? 'DESC' : 'ASC'}`,
    start: String(row),
  };
}
const activityFormat =
  /^activity:(0|[1-9][0-9]{0,18}):([1-9][0-9]{0,18})(?::(0|[1-9][0-9]{0,18}):(0|[1-9][0-9]{0,18}))?$/;
function activityCursor(url: URL, after: string) {
  if (url.searchParams.getAll('after').length > 1)
    fail(400, 'invalid_cursor', 'Supply after once.');
  const parts: (string | undefined)[] | undefined =
    after === '0' ? [] : activityFormat.exec(after)?.slice(1);
  if (!parts || parts.some((value) => value !== undefined && BigInt(value) > 9223372036854775807n))
    fail(400, 'invalid_cursor', 'Use the next_cursor returned for activity sorting.');
  return parts;
}
// Activity sorting pages by a latest-sequence and row pair, so empty conversations also have deterministic pages.
function activityPaging(
  { url, after }: { url: URL; after: string },
  descending: boolean,
  snapshot: { seq: string; row: string },
): ThreadPaging {
  const parts = activityCursor(url, after);
  const direction = descending ? 'DESC' : 'ASC';
  const [, , seq = snapshot.seq, row = snapshot.row] = parts;
  // The snapshot values are canonical unsigned decimal integers checked above.
  // Only conversations with activity since the snapshot need an index lookup.
  const latest =
    seq === snapshot.seq
      ? 'COALESCE(t.last_message_seq,0)'
      : `CASE WHEN t.last_message_seq>${seq} THEN COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.thread_id=t.id AND m.seq<=${seq}),0) ELSE COALESCE(t.last_message_seq,0) END`;
  return {
    cursor: `'activity:' || CAST(${latest} AS TEXT) || ':' || CAST(t.rowid AS TEXT) || ':${seq}:${row}'`,
    boundary:
      `t.rowid<=${row}` +
      (parts.length
        ? ` AND (${latest},t.rowid) ${descending ? '<' : '>'} (CAST(? AS INTEGER),CAST(? AS INTEGER))`
        : ''),
    values: parts.slice(0, 2).filter((value) => value !== undefined),
    orderBy: `${latest} ${direction},t.rowid ${direction}`,
    start: after,
  };
}
/** The conversation's latest message. Its content is a JSON column inside the row's JSON. */
function lastMessage(stored: string | null) {
  const message = stored === null ? null : parseJsonColumn(stored);
  return record(message) && typeof message.content === 'string'
    ? { ...message, content: parseJsonColumn(message.content) }
    : null;
}
// A brief list never returns the last body, avatars or per-member send counts.
function summaries(brief: boolean) {
  const extras = brief
    ? ''
    : `, 'avatar', pm.avatar, 'sent_count',
    (SELECT COUNT(*) FROM messages sent WHERE sent.thread_id=t.id AND sent.sender_id=pm.id)`;
  const latest = brief
    ? 'NULL'
    : `(SELECT json_object('type', m.type, 'content', m.content,
    'sender_id', m.sender_id, 'created_at', m.created_at) FROM messages m WHERE m.seq=t.last_message_seq)`;
  return `(SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind${extras}))
    FROM thread_members tm JOIN principals pm ON pm.id=tm.principal_id WHERE tm.thread_id=t.id) AS participants,
    ${latest} AS last_message`;
}
const briefThread = CompactThread.extend({
  members: z.array(participant),
  message_count: z.int().min(0),
  last_message_seq: z.int().nullable(),
});
export const listThreads = operation({
  client: 'list_threads',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  query: z.object({
    sort: refuse(
      z.enum(threadSort.options),
      { code: 'invalid_sort', message: 'sort must be created or activity.' },
      { code: 'invalid_sort', message: 'sort must be created or activity.' },
    ).default('created'),
    order: order('order must be asc or desc.'),
    // A row cursor for created sorting, an activity cursor for activity sorting; checked with the sort.
    after: z
      .string()
      .meta({ pattern: '^(?:[0-9]+|activity:[0-9]+:[0-9]+(?::[0-9]+:[0-9]+)?)$', default: '0' })
      .optional()
      .describe('Start at 0, then reuse next_cursor with the same sort and order.'),
    limit: limit(),
    compact: flag('compact must be supplied once as 0 or 1.', false, true).describe(
      'Use 1 for compact members, message_count and last_message_seq without avatars, per-member totals or last message bodies.',
    ),
    sidebar: flag('sidebar must be supplied once as 0 or 1.', false, true).describe(
      'Browser sessions may use 1 to omit custom channels after paging. Follow next_cursor while has_more, even for empty items.',
    ),
  }),
  summary: 'List accessible conversations',
  description:
    'Agents see their memberships; humans see all. Default created sorting preserves thread-row cursors. ' +
    'Activity sorting orders by latest message sequence, then thread row for empty-conversation ties; use order=desc for recently active conversations. ' +
    'Activity cursors are opaque and separate from message cursors. Refresh after=0 to rediscover conversations that gained messages while paging. ' +
    'Summaries never record message reads or ACKs.',
  responses: z.object({
    items: z.array(z.union([Thread, briefThread])),
    next_cursor: z.string().regex(/^(?:[0-9]+|activity:[0-9]+:[0-9]+(?::[0-9]+:[0-9]+)?)$/),
    has_more: z.boolean(),
  }),
  run(
    { env, url, p, request, identity },
    { query: { sort, order: direction, after = '0', limit: count, sidebar, compact } },
  ) {
    if (sidebar) requireBrowserSession(request, identity);
    const descending = direction === 'desc';
    const paging =
      sort === 'activity'
        ? activityPaging(
            { url, after },
            descending,
            one(
              env.DB,
              shape({ seq: column, row: column }),
              'SELECT CAST(COALESCE((SELECT MAX(seq) FROM messages),0) AS TEXT) seq, CAST(COALESCE(MAX(rowid),0) AS TEXT) row FROM threads',
            ) ?? fail(503, 'unavailable', 'Conversation snapshot unavailable.'),
          )
        : createdPaging(after, descending);
    // writeMessage maintains t.message_count in the send transaction. Migration 0041 repairs older totals.
    const results = many(
      env.DB,
      isThreadPageRow,
      `SELECT ${paging.cursor} AS cursor, t.*,
      ${summaries(compact)}
      ${pageSource(paging, sort, p.kind === 'agent')}`,
      ...paging.values,
      ...(p.kind === 'agent' ? [p.id] : []),
      count + 1,
    );
    // Match the sidebar's customChannel check after paging. Backfilling the page could pull
    // much larger groups into every refresh. Even an all-channel page consumes its cursor.
    const page = results.slice(0, count);
    const visible = sidebar ? page.filter((row) => !row.id.startsWith('thr_channel_')) : page;
    const items = visible.map((row) => {
      const participants = participantsOf(row.participants);
      const last_message = lastMessage(row.last_message);
      const thread = viewerTitle({ ...row, last_message, participants }, participants, p.id);
      return compact ? threadSummary(thread) : thread;
    });
    return reply({
      items,
      next_cursor: String(page.at(-1)?.cursor ?? paging.start),
      has_more: results.length > count,
    });
  },
  mcp: {
    readOnly: true,
    description:
      'List conversations with compact membership and counts. Default created ascending. Use sort:activity and order:desc for recent chats. Reuse next_cursor with the same sort and order. Use read_thread for content.',
    args: {
      ...toolPage,
      after: z.union([toolCursor, z.string().regex(activityFormat)]).optional(),
      sort: threadSort.optional(),
      order: sortOrder.optional(),
    },
    request: (args) => ({
      query: { ...pageQuery(args), sort: args.sort, order: args.order, compact: '1' },
    }),
  },
});

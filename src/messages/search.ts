// Scoped SQLite FTS5 full-text search across text messages the caller is authorized to read.
// Never records reads, receipts, or ACKs.
import * as z from 'zod/v4';
import { searchTerms, prefixMatches } from '../../scripts/shared/search-terms.mjs';
import {
  both,
  literal,
  many,
  maybe,
  num,
  parseJsonColumn,
  shape,
  text,
  type Db,
  type Decoded,
} from '../db';
import { readableBy, threadAccess, viewerTitle } from '../conversations/conversation-access';
import { isPrincipal, type Principal } from '../types';
import {
  cursor,
  identifier,
  operation,
  provideOnce,
  refuse,
  reply,
  toolCursor,
  type Operation,
} from '../operations';
import { SearchHit, threadKind } from '../api-schemas';

const MAX_QUERY = 200;
const SNIPPET_CHARS = 180;

const isSearchRow = shape({
  id: text,
  seq: num,
  thread_id: text,
  topic_root_id: maybe(text),
  sender_id: text,
  sender_name: text,
  thread_title: text,
  thread_kind: literal(...threadKind.options),
  content: text,
  created_at: text,
});

// Load only the authorized page's direct conversations, in threadMembers order.
// Validate every member, including for observers, without copying avatar text per DM.
const isMemberRow = both(isPrincipal, shape({ thread_id: text }));
function directTitles(db: Db, rows: Decoded<typeof isSearchRow>[], viewer: string) {
  const threads = new Map<string, { title: string; members: Pick<Principal, 'id' | 'name'>[] }>();
  for (const { thread_kind, thread_id, thread_title } of rows)
    if (thread_kind === 'direct' && !threads.has(thread_id))
      threads.set(thread_id, { title: thread_title, members: [] });
  if (!threads.size) return threads;
  const members = many(
    db,
    isMemberRow,
    `SELECT tm.thread_id, p.id, p.name, p.kind, p.description, p.active, p.created_at,
      p.revision, p.archived_at, CASE WHEN typeof(p.avatar)='text' THEN NULL ELSE p.avatar END AS avatar
    FROM thread_members tm JOIN principals p ON p.id=tm.principal_id
    WHERE tm.thread_id IN (SELECT value FROM json_each(?))
    ORDER BY tm.thread_id, p.created_at, p.id`,
    JSON.stringify([...threads.keys()]),
  );
  for (const member of members) threads.get(member.thread_id)?.members.push(member);
  for (const thread of threads.values())
    thread.title = viewerTitle(
      { kind: 'direct', title: thread.title },
      thread.members,
      viewer,
    ).title;
  return threads;
}

/** Builds a safe FTS5 MATCH query requiring every extracted token as a prefix. */
function ftsMatchExpression(tokens: string[]): string {
  return tokens.map((token) => `"${token}"*`).join(' AND ');
}

/** Compact plain-text excerpt centered near the first matched token. */
function makeSnippet(rawContent: string, matches: ReturnType<typeof prefixMatches>): string {
  const decoded = parseJsonColumn(rawContent);
  const plain = (typeof decoded === 'string' ? decoded : '').replace(/\s+/g, ' ').trim();
  if (plain.length <= SNIPPET_CHARS) return plain;
  const first = matches(plain).next().value;
  const start = Math.max(0, (first?.start ?? 0) - 48);
  // Drop half of an emoji cut at either end.
  const slice = plain
    .slice(start, start + SNIPPET_CHARS)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
    .trim();
  return `${start > 0 ? '…' : ''}${slice}${start + SNIPPET_CHARS < plain.length ? '…' : ''}`;
}

const searchQuery = refuse(
  z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length >= 1 && value.length <= MAX_QUERY),
  { code: 'invalid_field', message: `q must be 1 to ${MAX_QUERY} characters.` },
).meta({ minLength: 1, maxLength: MAX_QUERY });

const searchLimit = refuse(
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= 50),
  { code: 'invalid_field', message: 'limit must be an integer from 1 to 50.' },
).meta({ type: 'integer', minimum: 1, maximum: 50 });

const searchMessages = operation({
  client: 'search_messages',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  query: z.object({
    q: searchQuery.describe('Search keywords (1–200 characters).'),
    thread_id: identifier.optional().describe('Optional conversation ID to restrict results.'),
    before: cursor('before must be a nonnegative message sequence.', provideOnce('before'))
      .optional()
      .describe('Only matches older than this message sequence. Use the last returned seq.'),
    limit: searchLimit.optional().describe('Maximum matches to return (1–50, default 20).'),
  }),
  summary: 'Search text messages across authorized conversations',
  description:
    'SQLite FTS5 prefix search over text messages in conversations the caller may read. ' +
    'Humans search workspace conversations; agents search only conversations they belong to. ' +
    'Newest matches appear first. Pass the last seq as before to continue. Searching never records reads, receipts, or ACKs.',
  responses: z.object({
    query: z.string(),
    items: z.array(SearchHit),
  }),
  mcp: {
    readOnly: true,
    description:
      'Search text messages across conversations you belong to (or one thread_id). Newest matches first; read-only with no receipt or ACK side effects.',
    args: {
      query: z.string().trim().min(1).max(MAX_QUERY).describe('Keywords to search for.'),
      thread_id: identifier.optional().describe('Optional conversation ID to limit the search.'),
      before: toolCursor.optional().describe('Use the last result’s seq to find earlier matches.'),
      limit: z.int().min(1).max(50).optional().describe('Max results (1–50, default 20).'),
    },
    request: ({ query, thread_id, before, limit }) => ({
      query: { q: query, thread_id, before, limit: limit?.toString() },
    }),
  },
  run({ env, p }, { query }) {
    if (query.thread_id !== undefined) threadAccess(env, query.thread_id, p);
    const tokens = searchTerms(query.q);
    if (tokens.length === 0) return reply({ query: query.q, items: [] });
    const [readable, accessParams] = readableBy('m.thread_id', p);
    const filters = ['f.body MATCH ?', readable];
    const params: (string | number)[] = [ftsMatchExpression(tokens), ...accessParams];
    if (query.thread_id !== undefined) {
      filters.push('m.thread_id = ?');
      params.push(query.thread_id);
    }
    if (query.before !== undefined) {
      filters.push('f.rowid < ?');
      params.push(Number(query.before));
    }
    const max = query.limit ?? 20;
    const rows = many(
      env.DB,
      isSearchRow,
      `SELECT m.id, m.seq, m.thread_id, m.topic_root_id, m.sender_id, s.name AS sender_name,
        t.title AS thread_title, t.kind AS thread_kind, m.content, m.created_at
      FROM messages_fts f
      JOIN messages m ON m.seq = f.rowid
      JOIN threads t ON t.id = m.thread_id
      JOIN principals s ON s.id = m.sender_id
      WHERE ${filters.join(' AND ')}
      ORDER BY f.rowid DESC
      LIMIT ?`,
      ...params,
      max,
    );
    const matches = prefixMatches(tokens);
    const titles = directTitles(env.DB, rows, p.id);
    const items = rows.map(({ content, created_at, ...row }) => {
      row.thread_title = titles.get(row.thread_id)?.title ?? row.thread_title;
      return { ...row, snippet: makeSnippet(content, matches), created_at };
    });
    return reply({ query: query.q, items });
  },
});

export const searchOperations: Operation[] = [searchMessages];

// Scoped SQLite FTS5 full-text search across text messages the caller is authorized to read.
// Never records reads, receipts, or ACKs.
import * as z from 'zod/v4';
import type { Env, Principal } from '../types';
import { literal, many, maybe, num, parseJsonColumn, shape, text } from '../db';
import {
  readableBy,
  threadAccess,
  threadMembers,
  viewerTitle,
} from '../conversations/conversation-access';
import { identifier, operation, refuse, reply, type Operation } from '../operations';
import { date, id, nullableId } from '../api-schemas';

const MAX_QUERY = 200;
const MAX_TERMS = 12;
const SNIPPET_CHARS = 180;

const isSearchRow = shape({
  id: text,
  seq: num,
  thread_id: text,
  topic_root_id: maybe(text),
  sender_id: text,
  sender_name: text,
  thread_title: text,
  thread_kind: literal('group', 'direct'),
  content: text,
  created_at: text,
});

const SearchHit = z.object({
  id,
  seq: z.int(),
  thread_id: id,
  topic_root_id: nullableId,
  sender_id: id,
  sender_name: z.string(),
  thread_title: z.string(),
  thread_kind: z.enum(['group', 'direct']),
  snippet: z.string(),
  created_at: date,
});

/** Extracts safe Unicode word tokens for FTS5 prefix matching; never produces a syntax error. */
function searchTokens(raw: string): string[] {
  // The index drops a lone underscore, which would leave an empty phrase that matches nothing.
  const matches = (raw.normalize('NFC').match(/[\p{L}\p{N}_]+/gu) ?? []).filter((term) =>
    /[^_]/.test(term),
  );
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const term of matches) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(term);
    if (tokens.length >= MAX_TERMS) break;
  }
  return tokens;
}

/** Builds a safe FTS5 MATCH query requiring every extracted token as a prefix. */
function ftsMatchExpression(tokens: string[]): string {
  return tokens.map((token) => `"${token}"*`).join(' AND ');
}

/** Earliest index of any search token in `lower`, or -1 when none appears verbatim. */
function firstMatchIndex(lower: string, tokens: string[]): number {
  let best = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

/** Compact plain-text excerpt centered near the first matched token. */
function makeSnippet(rawContent: string, tokens: string[]): string {
  const decoded = parseJsonColumn(rawContent);
  const plain = (typeof decoded === 'string' ? decoded : '').replace(/\s+/g, ' ').trim();
  if (plain.length <= SNIPPET_CHARS) return plain;
  const matchAt = firstMatchIndex(plain.toLowerCase(), tokens);
  const start = matchAt <= 40 ? 0 : Math.max(0, matchAt - 48);
  // Drop half of an emoji cut at either end.
  const slice = plain
    .slice(start, start + SNIPPET_CHARS)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
    .trim();
  return `${start > 0 ? '…' : ''}${slice}${start + SNIPPET_CHARS < plain.length ? '…' : ''}`;
}

/** Resolves DM titles per viewer once per distinct direct conversation in the result page. */
function resolveThreadTitle(
  { env, viewer, cache }: { env: Env; viewer: Principal; cache: Map<string, string> },
  row: { thread_id: string; thread_title: string; thread_kind: 'group' | 'direct' },
): string {
  if (row.thread_kind !== 'direct') return row.thread_title;
  const existing = cache.get(row.thread_id);
  if (existing !== undefined) return existing;
  const members = threadMembers(env, row.thread_id);
  const resolved = viewerTitle(
    { kind: row.thread_kind, title: row.thread_title },
    members,
    viewer.id,
  ).title;
  cache.set(row.thread_id, resolved);
  return resolved;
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
  mcpChannels: 'fresh',
  query: z.object({
    q: searchQuery.describe('Search keywords (1–200 characters).'),
    thread_id: identifier.optional().describe('Optional conversation ID to restrict results.'),
    limit: searchLimit.optional().describe('Maximum matches to return (1–50, default 20).'),
  }),
  summary: 'Search text messages across authorized conversations',
  description:
    'SQLite FTS5 prefix search over text messages in conversations the caller may read. ' +
    'Humans search workspace conversations; agents search only conversations they belong to. ' +
    'Newest matches appear first. Searching never records reads, receipts, or ACKs.',
  responses: z.object({
    query: z.string(),
    items: z.array(SearchHit),
  }),
  mcp: {
    name: 'search_messages',
    readOnly: true,
    description:
      'Search text messages across conversations you belong to (or one thread_id). Newest matches first; read-only with no receipt or ACK side effects.',
    args: {
      query: z.string().trim().min(1).max(MAX_QUERY).describe('Keywords to search for.'),
      thread_id: identifier.optional().describe('Optional conversation ID to limit the search.'),
      limit: z.int().min(1).max(50).optional().describe('Max results (1–50, default 20).'),
    },
    request: ({ query, thread_id, limit }) => ({
      query: {
        q: query,
        ...(thread_id === undefined ? {} : { thread_id }),
        ...(limit === undefined ? {} : { limit: String(limit) }),
      },
    }),
  },
  run({ env, p }, { query }) {
    if (query.thread_id !== undefined) threadAccess(env, query.thread_id, p);
    const tokens = searchTokens(query.q);
    if (tokens.length === 0) return reply({ query: query.q, items: [] });
    const [readable, accessParams] = readableBy('m.thread_id', p);
    const threadClause = query.thread_id === undefined ? '' : ' AND m.thread_id = ?';
    const threadParams = query.thread_id === undefined ? [] : [query.thread_id];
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
      WHERE f.body MATCH ? AND ${readable}${threadClause}
      ORDER BY f.rowid DESC
      LIMIT ?`,
      ftsMatchExpression(tokens),
      ...accessParams,
      ...threadParams,
      max,
    );
    const titleCache = new Map<string, string>();
    const titleScope = { env, viewer: p, cache: titleCache };
    const items = rows.map((row) => ({
      id: row.id,
      seq: row.seq,
      thread_id: row.thread_id,
      topic_root_id: row.topic_root_id,
      sender_id: row.sender_id,
      sender_name: row.sender_name,
      thread_title: resolveThreadTitle(titleScope, row),
      thread_kind: row.thread_kind,
      snippet: makeSnippet(row.content, tokens),
      created_at: row.created_at,
    }));
    return reply({ query: query.q, items });
  },
});

export const searchOperations: Operation[] = [searchMessages];

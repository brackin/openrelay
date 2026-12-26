// Human notification feed: addressed deliveries with plain previews and the explicit bulk read.
import * as z from 'zod/v4';
import { unreadRange } from '../messages/unread-range';
import { fail } from '../security';
import { storedNotificationPreview } from './notification-preview';
import { lastSummary, many, maybe, num, one, run, shape, text, type Db, type Decoded } from '../db';
import {
  expectedPrincipal,
  limit,
  operation,
  refuse,
  reply,
  type Operation,
  type Refusal,
} from '../operations';
import { id } from '../api-schemas';
import { BrowserNotification, sequence } from '../status-schemas';

const addressed = `d.recipient_id=? AND d.wake_requested=1 AND m.sender_id<>?`;
const changed = 'Your signed-in identity changed. Reopen notifications.';
const fieldsOnce = { code: 'invalid_field', message: 'Provide query fields once.' };
/** A sequence cursor, at most SQLite's largest integer. */
const cursor = (field: string, once?: Refusal) =>
  refuse(
    sequence.refine((value) => !/^\d+$/.test(value) || BigInt(value) <= 9223372036854775807n),
    { code: 'invalid_cursor', message: `${field} must be a nonnegative sequence string.` },
    once,
  );

/** The latest addressed message and the unread count, across every addressed message. */
const addressedSummary = lastSummary((db: Db, principal: string) => {
  // Find the cutoff first so the count skips newer quiet and self deliveries.
  // CROSS JOIN checks seen rows before looking up message senders for unread candidates.
  return one(
    db,
    shape({ latest_seq: text, unread_count: num }),
    `WITH latest AS (
      SELECT COALESCE((
        SELECT d.message_seq FROM deliveries d JOIN messages m ON m.seq=d.message_seq
        WHERE ${addressed} ORDER BY d.message_seq DESC LIMIT 1
      ),0) AS seq
    )
    SELECT CAST(latest.seq AS TEXT) AS latest_seq, (
      SELECT COUNT(*) FROM deliveries d
      LEFT JOIN browser_message_reads r ON r.message_seq=d.message_seq AND r.principal_id=d.recipient_id
      CROSS JOIN messages m ON m.seq=d.message_seq
      WHERE ${addressed} AND d.message_seq>=? AND d.message_seq<=latest.seq AND r.message_seq IS NULL
    ) AS unread_count FROM latest`,
    principal,
    principal,
    principal,
    principal,
    unreadRange(db, principal)?.first ?? '0',
  );
});
const isNotificationRow = shape({
  id: text,
  seq: text,
  thread_id: text,
  topic_root_id: maybe(text),
  created_at: text,
  type: text,
  content: text,
  sender_id: text,
  sender_name: text,
  sender_kind: text,
  conversation_kind: text,
  conversation_title: text,
  read_at: maybe(text),
});
/** A page of the feed, within the snapshot that ends at `latest`. */
type FeedPage = {
  latest: string;
  before: string | null;
  limit: number;
  unreadOnly: boolean;
  unreadCount: number;
};
/** The page's notifications, newest first, with up to one extra row to detect more. */
function addressedPage(db: Db, principal: string, page: FeedPage) {
  if (page.latest === '0' || (page.unreadOnly && page.unreadCount === 0)) return [];
  // Stop at the last unread match instead of scanning older seen deliveries for another.
  // The global count remains an upper bound even when a cursor excludes newer matches.
  const lookahead = page.limit + 1;
  return many(
    db,
    isNotificationRow,
    `SELECT m.id,CAST(m.seq AS TEXT) AS seq,m.thread_id,m.topic_root_id,m.created_at,m.type,m.content,
      p.id AS sender_id,p.name AS sender_name,p.kind AS sender_kind,t.kind AS conversation_kind,
      CASE WHEN t.kind='direct' THEN COALESCE((SELECT peer.name FROM thread_members tm JOIN principals peer ON peer.id=tm.principal_id
        WHERE tm.thread_id=t.id AND tm.principal_id<>? ORDER BY peer.created_at,peer.id LIMIT 1),t.title) ELSE t.title END AS conversation_title,
      r.seen_at AS read_at
      FROM deliveries d
      LEFT JOIN browser_message_reads r ON r.message_seq=d.message_seq AND r.principal_id=d.recipient_id
      CROSS JOIN messages m ON m.seq=d.message_seq
      JOIN principals p ON p.id=m.sender_id JOIN threads t ON t.id=m.thread_id
      WHERE ${addressed} AND d.message_seq<=CAST(? AS INTEGER)
        ${page.before === null ? '' : 'AND d.message_seq<CAST(? AS INTEGER)'}
        ${page.unreadOnly ? 'AND r.message_seq IS NULL' : ''}
      ORDER BY d.message_seq DESC LIMIT ?`,
    principal,
    principal,
    principal,
    page.latest,
    ...(page.before === null ? [] : [page.before]),
    page.unreadOnly ? Math.min(lookahead, page.unreadCount) : lookahead,
  );
}
const notification = (row: Decoded<typeof isNotificationRow>) => ({
  id: row.id,
  seq: row.seq,
  thread_id: row.thread_id,
  topic_root_id: row.topic_root_id,
  created_at: row.created_at,
  preview: storedNotificationPreview(row.type, row.content),
  sender: { id: row.sender_id, name: row.sender_name, kind: row.sender_kind },
  conversation: { title: row.conversation_title, kind: row.conversation_kind },
  read_at: row.read_at,
});

const feed = operation({
  method: 'GET',
  path: '/browser/notifications',
  auth: 'browser',
  identity: changed,
  query: z.object({
    expected_principal_id: expectedPrincipal(fieldsOnce).describe(
      'Optional identity fence, supplied once. A different current identity returns 409 identity_changed.',
    ),
    before: cursor('before', fieldsOnce)
      .optional()
      .describe(
        'Optional exclusive upper sequence bound. Use next_cursor for older pages; supply once.',
      ),
    limit: limit(100, 20, { once: fieldsOnce }).describe('Maximum items, supplied once.'),
    unread_only: refuse(
      z
        .string()
        .refine((value) => value === 'true' || value === 'false')
        .transform((value) => value === 'true'),
      { code: 'invalid_field', message: 'unread_only must be true or false.' },
      fieldsOnce,
    )
      .meta({ type: 'boolean' })
      .default(false)
      .meta({ default: false })
      .describe(
        'Use true for server-filtered unread pages; false (default) includes read history. Supply once; other values are refused. Counters and latest_seq still describe all addressed messages.',
      ),
  }),
  summary: 'Read notifications addressed to this human',
  description:
    'Owner/human browser-session cookie only; any Authorization header is refused. GET may omit Origin; ' +
    'a supplied origin must match. Newest-first actual deliveries to this human with wake_requested=1, excluding own messages and observer-only conversations. ' +
    'Shared-channel recipients follow the send’s actual Everyone or narrowed recipient selection. ' +
    'Includes read history and a total addressed-unread count based on browser_message_reads; no delivery ACK or agent read is recorded. ' +
    'latest_seq identifies this response’s latest addressed snapshot even on older pages, or 0 when empty. ' +
    'Fetching or opening the dropdown never marks read. Invalid/duplicate pagination returns 400. ' +
    'Responses use no-store.',
  responses: z.object({
    items: z.array(BrowserNotification),
    unread_count: z.int().min(0),
    latest_seq: sequence,
    next_cursor: sequence,
    has_more: z.boolean(),
  }),
  run({ env, p }, { query: { before = null, limit, unread_only: unreadOnly } }) {
    // Read snapshot counters first so a concurrent arrival is never accidentally
    // included in a later "mark all read" action using this response's cutoff.
    const { latest_seq: latest, unread_count: unreadCount } = addressedSummary(env.DB, p.id) ?? {
      latest_seq: '0',
      unread_count: 0,
    };
    const results = addressedPage(env.DB, p.id, { latest, before, limit, unreadOnly, unreadCount });
    const items = results.slice(0, limit).map(notification);
    return reply({
      items,
      unread_count: unreadCount,
      latest_seq: latest,
      next_cursor: items.at(-1)?.seq ?? before ?? '0',
      has_more: results.length > limit,
    });
  },
});
const markRead = operation({
  method: 'POST',
  path: '/browser/notifications/read',
  auth: 'browser',
  origin: true,
  identity: changed,
  body: z.object({ through_seq: cursor('through_seq'), expected_principal_id: id.optional() }),
  summary: 'Explicitly mark addressed notifications read through a snapshot',
  description:
    'Owner/human browser-session cookie and exact same-origin Origin required; any Authorization header is refused. ' +
    'Optional expected_principal_id must match the current identity or returns 409 identity_changed before mutation. ' +
    'Use only after explicit Mark all read, with the displayed feed latest_seq. Saves browser_message_reads only for this human’s attention-requesting deliveries at or below that cutoff. ' +
    'Later arrivals stay unread. A cutoff above the current latest addressed notification returns 400 invalid_cursor. ' +
    'Idempotent; marked_read counts newly saved rows. Does not ACK deliveries, record agent retrieval, change agent topic markers, or invoke models.',
  responses: z.object({ ok: z.literal(true), marked_read: z.int().min(0) }),
  run({ env, p }, { body: { through_seq: through } }) {
    const latest = one(
      env.DB,
      shape({ seq: text }),
      `SELECT CAST(COALESCE(MAX(m.seq),0) AS TEXT) AS seq
      FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE ${addressed}`,
      p.id,
      p.id,
    );
    if (BigInt(through) > BigInt(latest?.seq ?? '0'))
      fail(400, 'invalid_cursor', 'through_seq is beyond the latest notification.');
    // The cutoff comes from the displayed snapshot. Messages arriving afterward
    // remain unread, and reading never acknowledges an agent delivery.
    const marked = run(
      env.DB,
      `INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
      SELECT m.seq,? FROM deliveries d JOIN messages m ON m.seq=d.message_seq
      WHERE ${addressed} AND m.seq<=CAST(? AS INTEGER)`,
      p.id,
      p.id,
      p.id,
      through,
    );
    return reply({ ok: true as const, marked_read: marked });
  },
});
export const notificationOperations: Operation[] = [feed, markRead];
/** Any other method on a notification path. */
export function otherNotificationMethods({ path }: { path: string }): never {
  fail(405, 'method_not_allowed', path.endsWith('/read') ? 'Use POST.' : 'Use GET.');
}

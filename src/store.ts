// Atomic message persistence on SQLite: row decoding, bounded pages, delivery ACKs.
import { messageType, type Message, type NewMessage, type NewThread, type Page } from './types';
import type { SortOrder } from './operation-fields';
import {
  both,
  exists,
  many,
  maybe,
  num,
  one,
  parseJsonColumn,
  run,
  shape,
  text,
  type Db,
  type Decoded,
} from './db';
import { hash } from './security';

const messageColumns = {
  seq: num,
  id: text,
  thread_id: text,
  sender_id: text,
  type: messageType,
  content: text,
  created_at: text,
  reply_to: maybe(text),
  mentions: maybe(text),
};
/** Export pages select messages without their topic root. */
export const isHistoryRow = shape(messageColumns);
export const isMessageRow = shape({
  ...messageColumns,
  topic_root_id: maybe(text),
  edited_at: maybe(text),
});
// Whole-row reads also carry the private retry hash and the retired migration 0029 column; decoding drops both.
// edited_at (migration 0043) is sent only once the sender edited the message, so unedited ones read as before.
type StoredMessage = Decoded<typeof isHistoryRow> & {
  topic_root_id?: string | null;
  request_hash?: unknown;
  text_mentions?: unknown;
  edited_at?: unknown;
  revision?: unknown;
  audience?: unknown;
};
// Bound serialized item content as well as item count. The API envelope and thread
// metadata are additional; a single oversized legacy item still makes progress.
const PAGE_ITEM_BYTES = 256 * 1024;
/** A stored value, unless the column is empty or absent. */
const present = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && value !== '';
const isTargets = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
/** The stored JSON array of mentioned principals; an empty or absent column mentions no one. */
export function mentionTargets(stored: string | null | undefined): string[] {
  const targets = parseJsonColumn(present(stored) ? stored : '[]');
  return isTargets(targets) ? targets : [];
}
function messageAudience(mentions: StoredMessage['mentions'], audience: unknown) {
  const targets = mentionTargets(mentions);
  return {
    ...(targets.length > 0 ? { mentions: targets } : {}),
    ...(audience === 'all' && targets.length ? { notify: 'all' as const } : {}),
    ...(audience === 'inherited' ? { inherited: true as const } : {}),
    ...(audience === 'review' ? { requires_recipients: true as const } : {}),
  };
}
// Keep metadata selected by each caller, but never expose the private retry hash.
export function decodeMessage<T extends StoredMessage>(row: T) {
  const {
    content,
    request_hash: _hash,
    text_mentions: _retired,
    audience,
    reply_to,
    mentions,
    topic_root_id,
    edited_at,
    revision,
    ...message
  } = row;
  return {
    ...message,
    ...(typeof revision === 'number' ? { revision } : {}),
    ...(present(reply_to) ? { reply_to } : {}),
    ...(present(topic_root_id) ? { topic_root_id } : {}),
    ...messageAudience(mentions, audience),
    ...(typeof edited_at === 'string' && present(edited_at) ? { edited_at } : {}),
    content: parseJsonColumn(content),
  };
}
export function decodedMessagePage<T extends { seq: number }>(
  values: Iterable<T>,
  cursor: number | string,
  hasMore = false,
): Page<T> {
  const items: T[] = [];
  let bytes = 2; // JSON array brackets.
  for (const item of values) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0);
    if (items.length && bytes + itemBytes > PAGE_ITEM_BYTES) {
      hasMore = true;
      break;
    }
    items.push(item);
    bytes += itemBytes;
  }
  return {
    items,
    next_cursor: String(items.at(-1)?.seq ?? cursor),
    has_more: hasMore,
  };
}
export function messagePage<T extends StoredMessage>(
  rows: T[],
  cursor: number | string,
  limit: number,
) {
  // Large messages can fill the page long before the row count limit.
  function* decoded() {
    for (const row of rows.slice(0, limit)) yield decodeMessage(row);
  }
  return decodedMessagePage(decoded(), cursor, rows.length > limit);
}

/** Two principals always share the same direct conversation. */
export const directThreadId = (members: string[]) =>
  `thr_dm_${hash([...members].sort().join(':')).slice(0, 40)}`;

/** Creates a conversation with its members; a direct conversation may already exist. Call inside tx. */
export function openThread(db: Db, thread: NewThread & { id: string; createdBy: string }) {
  const ignore = thread.kind === 'direct' ? 'OR IGNORE ' : '';
  run(
    db,
    `INSERT ${ignore}INTO threads(id, title, created_by, kind) VALUES (?, ?, ?, ?)`,
    thread.id,
    thread.title,
    thread.createdBy,
    thread.kind,
  );
  insertMembers(db, thread);
}
export function insertMembers(db: Db, { id, members }: { id: string; members: string[] }) {
  run(
    db,
    `INSERT OR IGNORE INTO thread_members(thread_id, principal_id) VALUES ${members.map(() => '(?, ?)').join(',')}`,
    ...members.flatMap((member) => [id, member]),
  );
}

/** The topic a reply joins (its target's root, or the target itself) and the conversation kind; undefined when the target is not in that conversation. */
export function replyTopic(db: Db, messageId: string, threadId: string) {
  const target = one(
    db,
    shape({ id: text, topic_root_id: maybe(text), kind: text }),
    'SELECT m.id,m.topic_root_id,t.kind FROM messages m JOIN threads t ON t.id=m.thread_id WHERE m.id=? AND m.thread_id=?',
    messageId,
    threadId,
  );
  return target && { root: target.topic_root_id ?? target.id, kind: target.kind };
}

// Writes a message, its new conversation, deliveries, topic followers and thread counters. Call inside tx.
export function writeMessage(db: Db, m: NewMessage) {
  if (m.new_thread) openThread(db, { ...m.new_thread, id: m.thread_id, createdBy: m.sender_id });
  run(
    db,
    `INSERT INTO messages(id, thread_id, sender_id, type, content, idempotency_key, request_hash, reply_to, mentions, topic_root_id, audience)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    m.id,
    m.thread_id,
    m.sender_id,
    m.type,
    JSON.stringify(m.content),
    m.idempotency_key,
    m.request_hash,
    m.reply_to ?? null,
    JSON.stringify(m.mentions || []),
    m.topic_root_id ?? null,
    m.audience,
  );
  if (m.recipients.length)
    run(
      db,
      `WITH recipients(recipient_id) AS (VALUES ${m.recipients.map(() => '(?)').join(',')})
    INSERT INTO deliveries(recipient_id, message_seq, wake_requested)
    SELECT r.recipient_id, m.seq, 1 FROM recipients r CROSS JOIN messages m WHERE m.id = ?`,
      ...m.recipients,
      m.id,
    );
  if (m.topic_followers !== undefined && m.topic_followers.length > 0)
    run(
      db,
      `INSERT OR IGNORE INTO topic_followers(topic_root_id,principal_id,following)
    SELECT ?,value,1 FROM json_each(?)`,
      m.topic_root_id ?? m.id,
      JSON.stringify(m.topic_followers),
    );
  run(
    db,
    'UPDATE threads SET message_count = message_count + 1, last_message_seq = (SELECT seq FROM messages WHERE id = ?) WHERE id = ?',
    m.id,
    m.thread_id,
  );
}

// The caller resolves recipients and writes in the same transaction.
export function putMessage(db: Db, m: NewMessage): Message {
  if (!m.new_thread) insertMembers(db, { id: m.thread_id, members: [m.sender_id] });
  writeMessage(db, m);
  const message = getMessage(db, m.id);
  if (!message) throw new Error(`Message ${m.id} was not stored.`);
  return message;
}

function getMessage(db: Db, id: string) {
  const row = one(db, isMessageRow, 'SELECT * FROM messages WHERE id = ?', id);
  return row ? decodeMessage(row) : null;
}

type PageOptions = { after: string; limit: number };
type InboxOptions = PageOptions & {
  include_acked: boolean;
  attention_only: boolean;
  turn: string | undefined;
  managed: boolean;
};

function warnSkippedPending(db: Db, principal: string, options: InboxOptions) {
  const cursor = Number(options.after);
  if (cursor <= 0 || options.include_acked || options.turn !== undefined || options.managed) return;
  if (
    exists(
      db,
      `SELECT 1 FROM deliveries WHERE recipient_id=? AND acked_at IS NULL AND message_seq<=? ${options.attention_only ? 'AND wake_requested=1' : ''}`,
      principal,
      cursor,
    )
  )
    console.warn(JSON.stringify({ code: 'inbox_cursor_skipped_pending', principal_id: principal }));
}

function inboxSource({ turn, managed, attention_only, include_acked }: InboxOptions) {
  // Start a scoped read at the attempt even when the recipient has a long backlog.
  if (turn !== undefined)
    return {
      keys: 'd',
      source: `delivery_turns w INDEXED BY turns_attempt
       CROSS JOIN deliveries d ON d.recipient_id=w.recipient_id AND d.message_seq=w.message_seq
       CROSS JOIN messages m ON m.seq=d.message_seq
       WHERE w.recipient_id=? AND w.message_seq>? AND w.attempt=?
         AND w.revision=COALESCE((SELECT MAX(id) FROM message_edits WHERE message_id=m.id),0)`,
    };

  // Managed attention starts at the remaining keys, skipping even a long run
  // of reservations. The delivery and turn still decide eligibility.
  const unclaimed = managed && attention_only && !include_acked;
  const keys = unclaimed ? 'a' : 'd';
  const deliveries = unclaimed
    ? 'unclaimed_attention a CROSS JOIN deliveries d USING (recipient_id,message_seq)'
    : 'deliveries d';
  return {
    keys,
    source: `${deliveries} JOIN messages m ON m.seq = d.message_seq
       WHERE ${keys}.recipient_id = ? AND ${keys}.message_seq > ?
       ${managed ? 'AND NOT EXISTS (SELECT 1 FROM delivery_turns w WHERE w.recipient_id=d.recipient_id AND w.message_seq=d.message_seq)' : ''}`,
  };
}

export function listInbox(db: Db, principal: string, options: InboxOptions) {
  const { after, limit, include_acked, attention_only, turn } = options;
  const cursor = Number(after);
  const { source, keys } = inboxSource(options);
  const rows = many(
    db,
    both(isMessageRow, shape({ acked_at: maybe(text) })),
    `SELECT m.*, d.acked_at, (SELECT MAX(id) FROM message_edits WHERE message_id=m.id) revision
    FROM ${source}
    ${include_acked ? '' : 'AND d.acked_at IS NULL'}
    ${attention_only ? 'AND d.wake_requested = 1' : ''}
    ORDER BY ${keys}.message_seq ASC LIMIT ?`,
    principal,
    cursor,
    ...(turn === undefined ? [] : [turn]),
    limit + 1,
  );
  if (!rows.length) warnSkippedPending(db, principal, options);
  return messagePage(rows, cursor, limit);
}

// Keep the newest page separate. An OR for cursor zero prevents SQLite from
// seeking to the sequence bound in the thread and topic indexes on later pages.
export function historyRange(
  column: 'seq' | 'root.seq',
  order: SortOrder,
  cursor: number,
): [string, number[]] {
  if (order === 'asc') return [`AND ${column}>? ORDER BY ${column} ASC`, [cursor]];
  if (cursor === 0) return [`ORDER BY ${column} DESC`, []];
  return [`AND ${column}<? ORDER BY ${column} DESC`, [cursor]];
}

// The caller checks access. A thread contains all messages, a topic only its replies.
export function messageHistory(
  db: Db,
  scope: { thread: string } | { topic: string },
  { after, limit, order }: PageOptions & { order: SortOrder },
) {
  const cursor = Number(after);
  const [range, params] = historyRange('seq', order, cursor);
  const [column, id] =
    'thread' in scope ? ['thread_id', scope.thread] : ['topic_root_id', scope.topic];
  const rows = many(
    db,
    isMessageRow,
    `SELECT * FROM messages WHERE ${column} = ? ${range} LIMIT ?`,
    id,
    ...params,
    limit + 1,
  );
  return messagePage(rows, cursor, limit);
}

export function ackMessage(db: Db, id: string, principal: string) {
  const receipt = shape({ acked_at: text, message_seq: num });
  const delivery =
    'WHERE recipient_id = ? AND message_seq = (SELECT seq FROM messages WHERE id = ?)';
  return (
    one(
      db,
      receipt,
      `UPDATE deliveries SET acked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      ${delivery} AND acked_at IS NULL RETURNING acked_at,message_seq`,
      principal,
      id,
    ) ?? one(db, receipt, `SELECT acked_at,message_seq FROM deliveries ${delivery}`, principal, id)
  );
}

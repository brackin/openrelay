// Agent retrieval receipts: message readers and recipients; separate from human unread state.
import * as z from 'zod/v4';
import { principalKind, type Env, type Message, type Principal } from '../types';
import { flag, refuse, type Refusal } from '../operations';
import {
  both,
  lastSummary,
  many,
  maybe,
  num,
  run,
  shape,
  text,
  type Db,
  type Decoded,
} from '../db';
import { memberOf } from '../conversations/conversation-access';

type MessageReference = Pick<Message, 'id' | 'seq'>;
const isReader = shape({ principal_id: text, name: text, read_at: text });
const isRecipient = shape({
  recipient_id: text,
  name: text,
  kind: principalKind,
  read_at: maybe(text),
  acked_at: maybe(text),
});
type Reader = Decoded<typeof isReader>;
type Recipient = Decoded<typeof isRecipient>;
type MessageReceipts = { message_id: string; readers: Reader[]; recipients: Recipient[] };

/** Only {thread}, without message bodies or receipts. */
export const metadataOnly = flag('metadata_only must be 0 or 1.', false, true).describe(
  'Use 1 to return only {thread}, with no message/topic bodies or agent read receipt. ' +
    'Omitted or 0 returns the ordinary bounded page. Supply at most once; duplicate or other values return 400.',
);
/** A message ID as every route accepts it. */
export const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
/** How a list of 1–`max` message IDs is documented. */
export const messageIdsDocs = (max: number) => ({
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9_-]{1,80}$' },
  minItems: 1,
  maxItems: max,
});
/** 1–`max` comma-separated message IDs, supplied once and kept in request order without duplicates. */
export const messageIdList = (max: number, refusal: Refusal, once = refusal) =>
  refuse(
    z
      .string()
      .transform((value) => value.split(','))
      .pipe(z.array(messageId).max(max))
      .transform((ids) => [...new Set(ids)]),
    refusal,
    once,
  ).meta(messageIdsDocs(max));
export const messageIds = messageIdList(50, {
  code: 'invalid_field',
  message: 'message_ids must contain 1–50 comma-separated message IDs.',
}).describe('Comma-separated message IDs, all belonging to this accessible conversation.');

// Call only after authorization, validation and byte/count pagination, using
// exactly the bodies returned by that endpoint. Human observation and the
// sender's own fetches never stand in for another agent's read.
export function recordMessageReads(
  env: Env,
  principal: Principal,
  messages: MessageReference[],
): void {
  if (principal.kind !== 'agent' || !messages.length) return;
  const sequences = [...new Set(messages.map((message) => message.seq))];
  // JSON keeps the query to a few bound parameters even for 100 replies plus a root.
  // The membership check is a second guard; no caller can write another reader.
  run(
    env.DB,
    `INSERT OR IGNORE INTO message_reads(message_seq, principal_id)
    SELECT m.seq, p.id FROM messages m JOIN principals p ON p.id=? AND p.kind='agent' AND p.active=1
    WHERE m.seq IN (SELECT value FROM json_each(?)) AND m.sender_id<>p.id
      AND ${memberOf('m.thread_id', 'p.id')}
      AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_seq=m.seq AND r.principal_id=p.id)`,
    principal.id,
    JSON.stringify(sequences),
  );
}

const isPeerRead = shape({
  principal_id: text,
  name: text,
  last_read_seq: num,
  last_read_at: text,
});
/**
 * Each peer's furthest sequence and most recent retrieval time can come from different messages.
 * Keep both maxima across the whole conversation or topic even when the page shows only one item.
 */
export const peerReads = lastSummary(
  (db: Db, viewer: string, ...[thread, topicRoot]: [string, string?]) => {
    // Separate root and reply lookups let SQLite use both indexes without walking the conversation.
    const messages =
      topicRoot === undefined
        ? 'SELECT seq FROM messages WHERE thread_id=?'
        : `SELECT seq FROM messages WHERE thread_id=? AND id=?
       UNION ALL SELECT seq FROM messages WHERE thread_id=? AND topic_root_id=?`;
    // Resolve names once per reader. Filter inactive identities before limiting the result.
    return many(
      db,
      isPeerRead,
      `WITH peers AS (
      SELECT r.principal_id, MAX(m.seq) AS last_read_seq, MAX(r.read_at) AS last_read_at
      FROM message_reads r JOIN (${messages}) m ON m.seq=r.message_seq
      WHERE r.principal_id<>? GROUP BY r.principal_id
    )
    SELECT peers.principal_id,p.name,peers.last_read_seq,peers.last_read_at
    FROM peers JOIN principals p ON p.id=peers.principal_id AND p.active=1
    ORDER BY peers.last_read_seq DESC, peers.principal_id LIMIT 20`,
      thread,
      ...(topicRoot === undefined ? [] : [topicRoot, thread, topicRoot]),
      viewer,
    );
  },
);

/** Rows grouped by message sequence, in row order, without the sequence. */
export function bySequence<T extends { message_seq: number }>(rows: T[]) {
  const groups = new Map<number, Omit<T, 'message_seq'>[]>();
  for (const { message_seq, ...row } of rows) {
    const group = groups.get(message_seq) ?? [];
    group.push(row);
    groups.set(message_seq, group);
  }
  return groups;
}

// All message references must already be authorized by the route. Readers may
// include Team members who read context without being delivery recipients.
export function messageReceipts(env: Env, messages: MessageReference[]): MessageReceipts[] {
  if (!messages.length) return [];
  const sequences = JSON.stringify(messages.map((message) => message.seq));
  const readers = many(
    env.DB,
    both(isReader, shape({ message_seq: num })),
    `SELECT r.message_seq, r.principal_id, p.name, r.read_at
    FROM message_reads r JOIN principals p ON p.id=r.principal_id
    WHERE r.message_seq IN (SELECT value FROM json_each(?))
    ORDER BY r.message_seq, r.read_at, r.principal_id`,
    sequences,
  );
  const recipients = many(
    env.DB,
    both(isRecipient, shape({ message_seq: num })),
    `SELECT d.message_seq, d.recipient_id, p.name, p.kind, r.read_at, d.acked_at
    FROM deliveries d JOIN principals p ON p.id=d.recipient_id
    LEFT JOIN message_reads r ON r.message_seq=d.message_seq AND r.principal_id=d.recipient_id
    WHERE d.message_seq IN (SELECT value FROM json_each(?))
    ORDER BY d.message_seq, d.recipient_id`,
    sequences,
  );
  const readersOf = bySequence(readers);
  const recipientsOf = bySequence(recipients);
  return messages.map((message) => ({
    message_id: message.id,
    readers: readersOf.get(message.seq) ?? [],
    recipients: recipientsOf.get(message.seq) ?? [],
  }));
}

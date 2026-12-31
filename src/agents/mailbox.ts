// Owner view of an Agent's mailbox; never records a check, takes a lease or acknowledges.
import type { Env } from '../types';
import { fail } from '../security';
import { isMessageRow, messagePage } from '../store';
import { both, lastSummary, many, maybe, num, one, shape, text, type Db } from '../db';

const statusCondition = {
  pending: 'AND d.acked_at IS NULL',
  acked: 'AND d.acked_at IS NOT NULL',
  all: '',
};
/** Totals cover every delivery, independent of the current page and filters. */
const mailboxTotals = lastSummary((db: Db, _viewer: string, agentId: string) => {
  // Count index entries. The pending index excludes both ACKs and settled deliveries.
  const totals = one(
    db,
    shape({ total: num, pending: num }),
    `SELECT (SELECT COUNT(*) FROM deliveries WHERE recipient_id=?) AS total,
      (SELECT COUNT(*) FROM deliveries INDEXED BY deliveries_pending
        WHERE recipient_id=? AND acked_at IS NULL) AS pending`,
    agentId,
    agentId,
  );
  return totals && { ...totals, acked: totals.total - totals.pending };
});
// Owner observation is deliberately separate from /inbox: it never records an
// Agent check, acquires a receiver lease, or acknowledges a delivery.
export function agentMailbox(
  env: Env,
  agentId: string,
  {
    viewer,
    status,
    before,
    limit,
    q: query,
  }: {
    viewer: string;
    status: keyof typeof statusCondition;
    before: string;
    limit: number;
    q: string;
  },
) {
  const agent = one(
    env.DB,
    shape({ id: text, name: text, avatar: maybe(text), active: num }),
    "SELECT id, name, avatar, active FROM principals WHERE id = ? AND kind = 'agent'",
    agentId,
  );
  if (!agent) fail(404, 'not_found', 'Agent not found.');
  const contains = (value: string) => '%' + value.replace(/[\\%_]/g, '\\$&') + '%';
  const pattern = contains(query);
  const isMailboxRow = both(
    isMessageRow,
    shape({
      acked_at: maybe(text),
      sender_name: text,
      sender_avatar: maybe(text),
      thread_title: text,
      thread_kind: text,
    }),
  );
  const results = many(
    env.DB,
    isMailboxRow,
    `SELECT m.id, m.seq, m.thread_id, m.sender_id, m.type, m.content, m.created_at, m.reply_to, m.topic_root_id, m.mentions, m.audience, m.edited_at,
      d.acked_at, p.name AS sender_name, p.avatar AS sender_avatar, t.title AS thread_title, t.kind AS thread_kind
    FROM deliveries d JOIN messages m ON m.seq = d.message_seq
    JOIN principals p ON p.id = m.sender_id JOIN threads t ON t.id = m.thread_id
    WHERE d.recipient_id = ? AND d.message_seq < ? ${statusCondition[status]}
      AND (? = '' OR m.content LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\')
    ORDER BY d.message_seq DESC LIMIT ?`,
    agentId,
    Number(before),
    query,
    // Content is stored as JSON, so quotes, backslashes and line breaks are escaped there.
    contains(JSON.stringify(query).slice(1, -1)),
    pattern,
    pattern,
    limit + 1,
  );
  const totals = mailboxTotals(env.DB, viewer, agentId);
  return { agent, totals, ...messagePage(results, before, limit) };
}

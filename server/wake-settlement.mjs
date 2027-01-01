// @ts-check
import { tx } from './sqlite.mjs';

/**
 * Advance the next check only for a fully settled batch. Leave its event,
 * identity and actual retirement to dispatch. Never change an active lease,
 * the quota window, or a retry deadline specified by the provider.
 * @param {import('./outbox.mjs').Transport} transport
 * @param {boolean} [recover] A restart can miss a notification after commit.
 */
export function wakeSettlementSql({ key, table }, recover = false) {
  // A recipient can have several MCP subscriptions. The ordinary notification
  // looks up only its own rows. Expose a state index condition only during
  // recovery. A state OR here can scan every queued subscription per ACK.
  const native = key === 'principal_id';
  const filter = native
    ? 'principal_id=:principal'
    : 'subscription_id IN (SELECT id FROM mcp_event_subscriptions WHERE principal_id=:principal)';
  const owner = native
    ? 'principal_id'
    : '(SELECT principal_id FROM mcp_event_subscriptions WHERE id=subscription_id)';
  const earliest = 'MAX(:now,cooldown_until,retry_after)';
  return `UPDATE ${table} SET next_attempt_at=${earliest},updated_at=:updated
    WHERE ${recover ? "state IN ('queued','retrying')" : filter}
    AND lease_id IS NULL AND next_attempt_at>${earliest}
    AND CASE state
      WHEN 'queued' THEN batch_seq IS NULL AND accepted_seq>0
      WHEN 'retrying' THEN batch_seq IS NOT NULL
      ELSE 0 END
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE recipient_id=${recover ? owner : ':principal'}
      AND acked_at IS NULL AND wake_requested=1
      AND message_seq>CASE WHEN batch_seq IS NULL THEN previous_accepted_seq ELSE accepted_seq END
      AND message_seq<=COALESCE(batch_seq,accepted_seq))`;
}

// A newer delivery can arrive while a POST is in flight. Either keep the
// recoverable lease or commit the final decision for both batches together.
/**
 * @param {import('./outbox.mjs').Outbox} queue
 * @param {import('./outbox.mjs').QueueRow} row
 * @param {{claim: import('./outbox.mjs').Claim, attempt: import('./outbox.mjs').Attempt, stamp:number}} result
 */
export function failLeasedBatch(queue, row, { claim, attempt, stamp }) {
  const { lease, batchSeq } = claim;
  const { retryAfter, status } = attempt;
  const { table, key, time } = queue.transport;
  // An MCP queue belongs to one URL. A native queue can change destinations,
  // so its per-agent cooldown must stay separate from the provider's wait.
  const cooldown = queue.transport.subscriptions ? retryAfter : 0;
  tx(queue.db, () => {
    const released = queue.write(
      `UPDATE ${table} SET lease_id=NULL,lease_until=NULL,retry_after=?,
        cooldown_until=MAX(cooldown_until,?),last_http_status=?,updated_at=?
      WHERE ${key}=? AND lease_id=?`,
      retryAfter,
      cooldown,
      status,
      time(stamp),
      row[key],
      lease,
    );
    if (released.changes) queue.fail(row, batchSeq, stamp);
  });
}

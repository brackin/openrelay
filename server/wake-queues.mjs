// @ts-check
// Queue setup for native wakes and MCP events. A reconnect replaces credentials
// and may replace the queue itself. A provider's wait follows its destination.
import { hash } from 'node:crypto';
import { MAX_DEFER_MS } from './outbox.mjs';

/** @import { DatabaseSync } from 'node:sqlite' */

/** @param {string} principal @param {string} url */
const destination = (principal, url) =>
  'native_' + hash('sha256', JSON.stringify([principal, url]));

/** Reuse only a live provider wait for this agent and callback. Reap old
 * deadlines and impossible times after a backwards clock correction.
 * @param {DatabaseSync} db @param {string} destination @param {number} stamp */
function restoredDeadline(db, destination, stamp) {
  db.prepare('DELETE FROM wake_retry_deadlines WHERE retry_after<=? OR retry_after>?').run(
    stamp,
    stamp + MAX_DEFER_MS,
  );
  const row = db
    .prepare('SELECT retry_after FROM wake_retry_deadlines WHERE destination=?')
    .get(destination);
  return Number(row?.retry_after ?? 0);
}

/** @param {DatabaseSync} db @param {{principal: string, url: string, retryAfter: number}} wait */
export function rememberNativeDeadline(db, { principal, url, retryAfter }) {
  db.prepare(`INSERT INTO wake_retry_deadlines(destination,retry_after) VALUES(?,?)
    ON CONFLICT(destination) DO UPDATE SET retry_after=excluded.retry_after
    WHERE excluded.retry_after>retry_after`).run(destination(principal, url), retryAfter);
}

/** On upgrade a live wait can predate the destination table. Capture it
 * before disabling an agent can remove the URL via the database trigger.
 * @param {DatabaseSync} db @param {number} stamp */
export function recoverNativeDeadlines(db, stamp) {
  for (const row of db
    .prepare(`SELECT t.principal_id,t.url,q.retry_after FROM native_wake_targets t
    JOIN native_wake_queue q USING(principal_id) WHERE q.retry_after>?`)
    .all(stamp))
    rememberNativeDeadline(db, {
      principal: String(row.principal_id),
      url: String(row.url),
      retryAfter: Number(row.retry_after),
    });
}

/** @param {DatabaseSync} db @param {{ principal: string, url?: string, stamp: number }} connection */
export function queueNative(db, { principal, url, stamp }) {
  const retryAfter = url ? restoredDeadline(db, destination(principal, url), stamp) : 0;
  db.prepare(`INSERT INTO native_wake_queue(principal_id,target_seq,state,next_attempt_at,updated_at,retry_after)
    SELECT ?,COALESCE(MAX(message_seq),0),?,?,?,? FROM deliveries WHERE recipient_id=? AND acked_at IS NULL AND wake_requested=1
    ON CONFLICT(principal_id) DO UPDATE SET target_seq=excluded.target_seq,
      state=excluded.state,next_attempt_at=MAX(excluded.next_attempt_at,cooldown_until),attempts=0,batch_seq=NULL,event_id=NULL,event_body=NULL,
      accepted_seq=0,last_accepted_at=NULL,
      retry_after=excluded.retry_after,
      lease_id=NULL,lease_until=NULL,last_http_status=NULL,updated_at=excluded.updated_at`).run(
    principal,
    url ? 'queued' : 'waiting_for_connection',
    url ? Math.max(stamp, retryAfter) : null,
    new Date(stamp).toISOString(),
    retryAfter,
    principal,
  );
}

/**
 * Queues current mail for a new or revived subscription, or one whose new secret may fix failed
 * deliveries. A renewal keeps its queue.
 * @param {DatabaseSync} db
 * @param {import('./mcp-events.mjs').Subscription} subscription
 */
export function queueSubscription(db, { binding, id, savedAt, rotated, revived }) {
  const restart =
    revived ||
    (rotated &&
      !!db
        .prepare("SELECT 1 FROM mcp_event_queue WHERE subscription_id=? AND state='failed'")
        .get(id));
  return db
    .prepare(`INSERT INTO mcp_event_queue(subscription_id,target_seq,state,next_attempt_at,updated_at,cooldown_until,retry_after)
        SELECT :id,COALESCE(MAX(message_seq),0),CASE WHEN MAX(message_seq) IS NOT NULL THEN 'queued' ELSE 'idle' END,
          CASE WHEN MAX(message_seq) IS NOT NULL THEN MAX(:savedAt,:wait) END,:savedAt,:wait,:wait
        FROM deliveries WHERE recipient_id=:principal AND acked_at IS NULL AND wake_requested=1
        ON CONFLICT(subscription_id) DO UPDATE SET
          target_seq=MAX(target_seq,excluded.target_seq),
          accepted_seq=CASE WHEN :restart THEN 0 ELSE accepted_seq END,
          state=CASE WHEN :restart THEN excluded.state WHEN :rotated AND state='sending' THEN 'queued' ELSE state END,
          cooldown_until=CASE WHEN :restart THEN MAX(cooldown_until,retry_after) ELSE cooldown_until END,
          next_attempt_at=CASE WHEN :restart THEN MAX(excluded.next_attempt_at,cooldown_until,retry_after) WHEN :rotated AND state='sending' THEN MAX(:savedAt,cooldown_until) ELSE next_attempt_at END,
          lease_id=CASE WHEN :releaseLease THEN NULL ELSE lease_id END,
          lease_until=CASE WHEN :releaseLease THEN NULL ELSE lease_until END,
          attempts=CASE WHEN :restart THEN 0 ELSE attempts END,
          batch_seq=CASE WHEN :restart THEN NULL ELSE batch_seq END,
          event_id=CASE WHEN :restart THEN NULL ELSE event_id END,
          event_body=CASE WHEN :restart THEN NULL ELSE event_body END,
          updated_at=excluded.updated_at RETURNING next_attempt_at`)
    .get({
      id,
      savedAt,
      wait: revived ? restoredDeadline(db, id, savedAt) : 0,
      principal: binding.principal_id,
      restart: Number(restart),
      rotated: Number(rotated),
      releaseLease: Number(rotated || revived),
    })?.next_attempt_at;
}

// @ts-check
// Native wake transport: Grok Bot Routine webhooks and Claude routine API triggers on the shared
// outbox engine. Validates targets with wake-target.mjs and sends only through outbox.mjs and
// webhook-fetch.mjs.
import { createHmac, randomUUID } from 'node:crypto';
import { ignoreInternalWrites, tx } from './sqlite.mjs';
import { WAKE_PROVIDERS, validateNativeWakeTarget } from './wake-target.mjs';
import { COALESCE_MS, LEASE_MS, MAX_ATTEMPTS, Outbox, WINDOW_MS, activeStates } from './outbox.mjs';

/**
 * @typedef {import('./outbox.mjs').QueueRow} QueueRow
 * @typedef {import('./wake-target.mjs').WakeTarget} WakeTarget
 * @typedef {import('./outbox.mjs').Claim & { eventId: string, body:string }} WakeClaim
 * @typedef {{ start: number, attempts: number }} Window
 * @typedef {{ agent: { active: number }, target: { provider: string, revision: string } | undefined, queued: QueueRow | undefined, pending: number }} WakeFacts
 */

// The gap after each attempt and the hourly cap, per provider. Every Claude routine fire starts a
// new cloud session (no idempotency; 30 fires an hour per routine), so a run gets three minutes
// to handle and acknowledge its mail before another is asked for, and retries wait as long.
/** @type {{ [provider: string]: { cooldownMs: number, perHour: number } }} */
const LIMITS = {
  grokbot: { cooldownMs: 2000, perHour: 120 },
  claude: { cooldownMs: 3 * 60000, perHour: 20 },
  webhook: { cooldownMs: 2000, perHour: 120 },
};
/** @param {string | undefined} provider */
const limits = (provider = 'grokbot') => LIMITS[provider];
/** @param {number | string} value */
const iso = (value) => new Date(value).toISOString();

// Both providers take Bearer authentication and accept a wake only with HTTP 200.
/** @type {import('./outbox.mjs').Transport} */
const transport = {
  table: 'native_wake_queue',
  key: 'principal_id',
  clears: 'batch_seq=NULL,event_id=NULL,event_body=NULL',
  deferred: 'native_wake_dispatch_deferred',
  timeoutMs: 8000,
  time: iso,
  accepted: (status) => status === 200,
  delay: (attempts) => 30000 * 2 ** Math.max(0, attempts - 1),
  terminal: () => false,
};

/** @param {WakeTarget} target @param {Record<string,unknown>|undefined} prior */
function sameTarget(target, prior) {
  return (
    prior?.provider === target.provider && prior.url === target.url && prior.token === target.token
  );
}
/** @param {WakeFacts} facts */
function wakeState({ agent, target, pending, queued }) {
  if (!agent.active) return 'disabled';
  if (!target) return 'waiting_for_connection';
  if (!pending) return 'idle';
  return queued?.state ?? 'ready';
}
// The queue row's attempt history, or empty values before the first wake.
/** @param {QueueRow | undefined} queued */
const attemptHistory = (queued) => ({
  attempts: queued?.attempts ?? 0,
  last_attempt_at: queued?.last_attempt_at ?? null,
  last_accepted_at: queued?.last_accepted_at ?? null,
  last_http_status: queued?.last_http_status ?? null,
});
/** @param {WakeFacts} facts */
const nextAttempt = ({ target, pending, queued }) =>
  target && pending && queued?.next_attempt_at != null ? iso(queued.next_attempt_at) : null;
// Only a mailbox-change signal is sent; message bodies and private context stay here. A Claude
// routine receives fixed text, which it sees as untrusted context beside its saved prompt.
export const CLAUDE_FIRE_TEXT =
  'Relay: new messages are waiting for this agent. Check the Relay inbox now.';
export class NativeWakeDispatcher extends Outbox {
  /** @param {import('node:sqlite').DatabaseSync} database @param {import('./outbox.mjs').Options} [options] */
  constructor(database, { pollIntervalMs = 2000, ...options } = {}) {
    super(database, transport, { pollIntervalMs, ...options });
  }
  /** @param {string} principal */
  async status(principal) {
    const facts = this.wakeFacts(principal);
    const { agent, target, pending } = facts;
    const state = wakeState(facts);
    const { cooldownMs, perHour } = limits(target?.provider);
    const connected = !!target && !!agent.active;
    return {
      supported: true,
      available_providers: WAKE_PROVIDERS,
      provider: target?.provider ?? null,
      configured: !!target,
      revision: target?.revision ?? '0',
      automatic_wake: connected && !['failed', 'invalid'].includes(state),
      state,
      stalled: connected && pending > 0 && this.stalled(principal, this.clock()),
      manual_retry_available: this.manualRetry(facts, state),
      pending_wake_count: pending,
      ...attemptHistory(facts.queued),
      next_attempt_at: nextAttempt(facts),
      cooldown_seconds: cooldownMs / 1000,
      max_attempts_per_hour: perHour,
      accepted_means:
        'The app accepted a wake request; messages remain pending until the agent acknowledges them.',
    };
  }
  /**
   * The agent, its wake target and queue row, and its pending wake count.
   * @param {string} principal @returns {WakeFacts}
   */
  wakeFacts(principal) {
    const agent = this.requireAgent(principal);
    const target = /** @type {WakeFacts['target']} */ (
      this.db
        .prepare('SELECT provider,revision FROM native_wake_targets WHERE principal_id=?')
        .get(principal)
    );
    const queued = /** @type {QueueRow | undefined} */ (
      this.db.prepare('SELECT * FROM native_wake_queue WHERE principal_id=?').get(principal)
    );
    const pending = this.pendingWake(principal, 'count') ?? 0;
    return { agent, target, queued, pending };
  }
  // This dispatcher runs even on polling-only servers. Check once per minute
  // without depending on anyone opening Settings. One warning per incident.
  /** @type {Set<string>} */
  overdue = new Set();
  /** @param {number} stamp */
  checkHealth(stamp) {
    const current = new Set();
    const rows = this.db
      .prepare(`SELECT p.id,a.last_checked_at,m.created_at FROM principals p
      LEFT JOIN agent_receiving_activity a ON a.principal_id=p.id
      JOIN messages m ON m.seq=(SELECT message_seq FROM deliveries WHERE recipient_id=p.id
        AND acked_at IS NULL AND wake_requested=1 ORDER BY message_seq LIMIT 1)
      WHERE p.active=1 AND p.kind='agent' AND m.created_at<=?`)
      .all(iso(stamp - 300000));
    for (const row of rows) {
      const principal = String(row.id);
      current.add(principal);
      if (!this.overdue.has(principal)) {
        const inactive =
          !row.last_checked_at || String(row.last_checked_at) < String(row.created_at);
        console.warn(
          JSON.stringify({
            code: 'wake_unhandled',
            principal_id: principal,
            receiver_inactive: inactive,
          }),
        );
      }
    }
    this.overdue = current;
  }
  /**
   * A connected, enabled agent with pending mail and no active or leased batch.
   * @param {WakeFacts} facts @param {string} state
   */
  manualRetry({ agent, target, queued, pending }, state) {
    return (
      !!target &&
      !!agent.active &&
      pending > 0 &&
      !activeStates.includes(state) &&
      !(queued?.lease_id && queued.lease_until > this.clock())
    );
  }
  /** @param {string} principal @param {unknown} value A target, or null to disconnect. @param {(revision:string)=>void} [approve] */
  async configure(principal, value, approve) {
    const agent = this.requireAgent(principal);
    if (value !== null && !agent.active) throw new Error('Choose an enabled agent.');
    const target = value === null ? null : validateNativeWakeTarget(value),
      stamp = this.clock();
    tx(this.db, () => {
      const prior = this.db
        .prepare('SELECT provider,url,token,revision FROM native_wake_targets WHERE principal_id=?')
        .get(principal);
      approve?.(String(prior?.revision ?? '0'));
      if (target && sameTarget(target, prior)) return;
      if (target)
        this.db
          .prepare(`INSERT INTO native_wake_targets(principal_id,provider,url,token,revision,updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(principal_id) DO UPDATE SET provider=excluded.provider,url=excluded.url,token=excluded.token,revision=excluded.revision,updated_at=excluded.updated_at`)
          .run(principal, target.provider, target.url, target.token, randomUUID(), iso(stamp));
      else this.db.prepare('DELETE FROM native_wake_targets WHERE principal_id=?').run(principal);
      this.db
        .prepare(`INSERT INTO native_wake_queue(principal_id,target_seq,state,next_attempt_at,updated_at)
        SELECT ?,COALESCE(MAX(message_seq),0),?,?,? FROM deliveries WHERE recipient_id=? AND acked_at IS NULL AND wake_requested=1
        ON CONFLICT(principal_id) DO UPDATE SET target_seq=excluded.target_seq,
          state=excluded.state,next_attempt_at=excluded.next_attempt_at,attempts=0,batch_seq=NULL,event_id=NULL,event_body=NULL,
          accepted_seq=0,last_accepted_at=NULL,
          lease_id=NULL,lease_until=NULL,last_http_status=NULL,updated_at=excluded.updated_at`)
        .run(
          principal,
          target ? 'queued' : 'waiting_for_connection',
          target ? stamp : null,
          iso(stamp),
          principal,
        );
    });
    return this.status(principal);
  }
  /** @param {string} principal @param {(revision:string)=>void} [approve] */
  async retry(principal, approve) {
    tx(this.db, () => {
      if (approve) {
        const target = this.db
          .prepare('SELECT revision FROM native_wake_targets WHERE principal_id=?')
          .get(principal);
        approve(String(target?.revision ?? '0'));
      }
      const stamp = this.clock();
      // An explicit new request may re-check accepted-but-unhandled mail. Repeated
      // clicks do not replace an active batch, skip its cooldown, or reset quotas.
      this.db
        .prepare(`INSERT INTO native_wake_queue(principal_id,target_seq,batch_seq,event_id,state,next_attempt_at,updated_at)
      SELECT ?,d.message_seq,d.message_seq,?,'queued',?,? FROM deliveries d
      WHERE d.recipient_id=? AND d.acked_at IS NULL AND d.wake_requested=1
        AND EXISTS(SELECT 1 FROM principals WHERE id=? AND kind='agent' AND active=1)
        AND EXISTS(SELECT 1 FROM native_wake_targets WHERE principal_id=?)
      ORDER BY d.message_seq DESC LIMIT 1
      ON CONFLICT(principal_id) DO UPDATE SET target_seq=excluded.target_seq,batch_seq=excluded.batch_seq,
        event_id=excluded.event_id,event_body=NULL,state='queued',next_attempt_at=MAX(excluded.next_attempt_at,native_wake_queue.cooldown_until),
        accepted_seq=0,attempts=0,lease_id=NULL,lease_until=NULL,last_http_status=NULL,updated_at=excluded.updated_at
      WHERE native_wake_queue.state NOT IN ('queued','sending','retrying','rate_limited')
        AND (native_wake_queue.lease_id IS NULL OR native_wake_queue.lease_until<=?)`)
        .run(
          principal,
          'wake_manual_' + randomUUID(),
          stamp + COALESCE_MS,
          iso(stamp),
          principal,
          principal,
          principal,
          stamp,
        );
    });
    return this.status(principal);
  }
  /** @param {string} principal @param {number} stamp */
  prepareWake(principal, stamp) {
    const record = /** @type {QueueRow | undefined} */ (
      this.db
        .prepare(`SELECT q.*,p.active,c.provider,c.url,c.token,c.revision
      FROM native_wake_queue q JOIN principals p ON p.id=q.principal_id
      LEFT JOIN native_wake_targets c ON c.principal_id=q.principal_id WHERE q.principal_id=?`)
        .get(principal)
    );
    if (!this.due(record, stamp)) return;
    const target = this.connectedTarget(record, stamp);
    if (!target) return;
    const batchSeq = this.pendingBatchSeq(record, principal, stamp);
    if (batchSeq === null || this.handlingPrevious(record, principal, stamp)) return;
    // A routine may have started even though its response never arrived.
    if (target.provider === 'claude' && record.state === 'sending') {
      this.fail(record, batchSeq, stamp);
      return;
    }
    const window = this.sendWindow(record, stamp);
    if (!window) return;
    const claim = this.claimIfCurrent(record, { principal, batchSeq, window }, stamp);
    if (!claim) return;
    return { record, target, claim };
  }
  /** @param {string} principal */
  async dispatch(principal) {
    if (this.stopped) return;
    const wake = this.prepareWake(principal, this.clock());
    if (!wake) return;
    const { record, target, claim } = wake;
    if (record.batch_seq != null)
      console.warn(
        JSON.stringify({
          code: 'wake_redelivery',
          principal_id: principal,
          attempt: record.attempts + 1,
        }),
      );
    const attempt = await this.send(target.url, this.wakeRequest(target, claim));
    const current = /** @type {QueueRow | undefined} */ (
      this.db
        .prepare(`SELECT q.* FROM native_wake_queue q JOIN principals p ON p.id=q.principal_id
      JOIN native_wake_targets c ON c.principal_id=q.principal_id WHERE q.principal_id=? AND q.lease_id=? AND c.revision=? AND p.active=1`)
        .get(principal, claim.lease, record.revision)
    );
    if (!current) return;
    if (target.provider === 'claude' && attempt.status === null) {
      this.db
        .prepare(
          'UPDATE native_wake_queue SET lease_id=NULL,lease_until=NULL WHERE principal_id=? AND lease_id=?',
        )
        .run(principal, claim.lease);
      this.fail(current, claim.batchSeq, this.clock());
    } else this.settle(current, claim, attempt);
  }
  /**
   * The row's validated target, or null after resting a disabled, unconnected or invalid row.
   * @param {QueueRow} record @param {number} stamp
   */
  connectedTarget(record, stamp) {
    if (!record.active) {
      this.stop(record, 'disabled', stamp);
      return null;
    }
    if (!record.provider) {
      this.stop(record, 'waiting_for_connection', stamp);
      return null;
    }
    try {
      return validateNativeWakeTarget(record);
    } catch {
      this.stop(record, 'invalid', stamp);
      return null;
    }
  }
  /** @param {string} principal @param {string} eventId @param {number} batchSeq */
  eventBody(principal, eventId, batchSeq) {
    const summary = this.db
      .prepare(`SELECT COUNT(*) AS pending_count,
        (SELECT MAX(version) FROM coordination_revisions) AS coordination_version
      FROM deliveries WHERE recipient_id=? AND acked_at IS NULL AND wake_requested=1 AND message_seq<=?`)
      .get(principal, batchSeq);
    return JSON.stringify({
      type: 'openrelay.mailbox_changed',
      principal_id: principal,
      event_id: eventId,
      latest_seq: batchSeq,
      ...summary,
    });
  }
  /** @param {{ provider: string, token: string }} target @param {WakeClaim} batch @returns {RequestInit} */
  wakeRequest(target, { eventId, body }) {
    // Claude only accepts the fixed trigger text. Other receivers get counts, never content.
    if (target.provider === 'claude')
      return {
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + target.token,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({ text: CLAUDE_FIRE_TEXT }),
      };
    if (target.provider === 'webhook') {
      const timestamp = String(Math.floor(this.clock() / 1000));
      const signature = createHmac('sha256', target.token)
        .update(`${timestamp}.${body}`)
        .digest('hex');
      return {
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': eventId,
          'X-OpenRelay-Timestamp': timestamp,
          'X-OpenRelay-Signature': 'sha256=' + signature,
        },
        body,
      };
    }
    return {
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + target.token,
        'Idempotency-Key': eventId,
      },
      body,
    };
  }
  /**
   * The sequence of the batch to send: the claimed one, or else the newest pending wake. Null
   * after resting an idle row, or retiring a claimed batch that was handled elsewhere. The attempt
   * limit is enforced later, by sendWindow().
   * @param {QueueRow} record @param {string} principal @param {number} stamp
   * @returns {number | null}
   */
  pendingBatchSeq(record, principal, stamp) {
    const latest = this.latestInBatch(record, stamp, (through) => {
      const seq = this.pendingWake(principal, 'latest', through);
      return seq ? { seq } : undefined;
    });
    if (!latest) return null;
    // Before the first attempt, or after a single explicit rate-limit rejection,
    // an ACK can safely narrow the batch. Preserve identity on uncertain retries.
    if (
      record.batch_seq == null ||
      !record.attempts ||
      (record.attempts === 1 && record.last_http_status === 429)
    )
      return latest.seq;
    return record.batch_seq;
  }
  /**
   * The hourly window with this attempt, or null after deferring the row (hourly quota or
   * cooldown) or failing it at the attempt limit (MAX_ATTEMPTS).
   * @param {QueueRow} record @param {number} stamp
   * @returns {Window | null}
   */
  sendWindow(record, stamp) {
    // A window that starts in the future was set by a wrong clock.
    const newWindow = Math.abs(stamp - record.window_start) >= WINDOW_MS;
    const window = {
      start: newWindow ? stamp : record.window_start,
      attempts: newWindow ? 0 : record.window_attempts,
    };
    if (window.attempts >= limits(record.provider).perHour) {
      this.defer(record, { state: 'rate_limited', until: window.start + WINDOW_MS }, stamp);
      return null;
    }
    if (record.attempts >= MAX_ATTEMPTS) {
      this.fail(record, record.batch_seq, stamp);
      return null;
    }
    if (record.cooldown_until > stamp) {
      this.defer(record, { state: null, until: record.cooldown_until }, stamp);
      return null;
    }
    return window;
  }
  /**
   * Leases the row for one attempt, only if it is still due, unleased, enabled and on the same
   * target revision. Null when another worker or change won.
   * @param {QueueRow} record
   * @param {{ principal: string, batchSeq: number, window: Window }} batch
   * @param {number} stamp
   * @returns {WakeClaim | null}
   */
  claimIfCurrent(record, { principal, batchSeq, window }, stamp) {
    // Once claimed, the batch and event ID stay fixed across uncertain retries.
    const narrowed = record.attempts > 0 && record.batch_seq !== batchSeq;
    const eventId = narrowed
      ? 'wake_' + randomUUID()
      : (record.event_id ?? 'wake_' + principal + '_' + record.revision + '_' + batchSeq);
    const body =
      record.event_id === eventId && record.event_body
        ? record.event_body
        : this.eventBody(principal, eventId, batchSeq);
    const lease = randomUUID();
    const claimed = this.db
      .prepare(`UPDATE native_wake_queue SET state='sending',batch_seq=?,event_id=?,event_body=?,attempts=attempts+1,
      lease_id=?,lease_until=?,next_attempt_at=?,last_attempt_at=?,last_http_status=NULL,
      cooldown_until=?,window_start=?,window_attempts=?,updated_at=?
      WHERE principal_id=? AND state IN ('queued','sending','retrying','rate_limited') AND next_attempt_at<=?
      AND (lease_id IS NULL OR lease_until<=?) AND EXISTS(SELECT 1 FROM principals WHERE id=? AND active=1)
      AND EXISTS(SELECT 1 FROM native_wake_targets WHERE principal_id=? AND revision=?)
      RETURNING attempts`)
      .get(
        batchSeq,
        eventId,
        body,
        lease,
        stamp + LEASE_MS,
        stamp + LEASE_MS,
        iso(stamp),
        stamp + limits(record.provider).cooldownMs,
        window.start,
        window.attempts + 1,
        iso(stamp),
        principal,
        stamp,
        stamp,
        principal,
        principal,
        record.revision,
      );
    if (claimed) ignoreInternalWrites(this.db, 1);
    return claimed ? { lease, batchSeq, eventId, body } : null;
  }
}

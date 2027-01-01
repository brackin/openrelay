// @ts-check
// Native wake transport: Grok Bot Routine webhooks and Claude routine API triggers on the shared
// outbox engine. Validates targets with wake-target.mjs and sends only through outbox.mjs and
// webhook-fetch.mjs.
import { createHmac, randomUUID } from 'node:crypto';
import { ignoreInternalWrites, tx } from './sqlite.mjs';
import { failLeasedBatch } from './wake-settlement.mjs';
import { WAKE_PROVIDERS, validateNativeWakeTarget } from './wake-target.mjs';
import { LEASE_MS, MAX_ATTEMPTS, Outbox, WINDOW_MS, activeStates } from './outbox.mjs';

/**
 * @typedef {import('./outbox.mjs').QueueRow} QueueRow
 * @typedef {import('./outbox.mjs').WakeAgent} WakeAgent
 * @typedef {import('./wake-target.mjs').WakeTarget} WakeTarget
 * @typedef {import('./outbox.mjs').Claim & { eventId: string, body:string }} WakeClaim
 * @typedef {{ start: number, attempts: number }} Window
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

/** @param {WakeTarget|null} target @param {Record<string,unknown>|undefined} prior */
function sameTarget(target, prior) {
  if (!target || !prior) return false;
  const { provider, url, token } = target;
  return prior.provider === provider && prior.url === url && prior.token === token;
}
/** @param {WakeAgent} agent @param {QueueRow} row */
function wakeState({ active, pending }, row) {
  if (!active) return 'disabled';
  if (!row.provider) return 'waiting_for_connection';
  if (!pending) return 'idle';
  return row.state ?? 'ready';
}
// Manual retries require pending work with neither an active batch nor an outstanding lease.
/** @param {QueueRow} row @param {string} state @param {number} stamp */
const canRetry = (row, state, stamp) =>
  !activeStates.includes(state) && !(row.lease_id && row.lease_until > stamp);
/** @param {QueueRow} row @param {number} pending */
const nextAttempt = (row, pending) =>
  row.provider && pending && row.next_attempt_at != null ? iso(row.next_attempt_at) : null;

// Only a mailbox-change signal is sent; message bodies and private context stay here. A Claude
// routine receives fixed text, which it sees as untrusted context beside its saved prompt.
export const CLAUDE_FIRE_TEXT =
  'Relay: new messages are waiting for this agent. Check the Relay inbox now.';
export class NativeWakeDispatcher extends Outbox {
  /** @type {Map<string, { controller: AbortController, lease: string }>} */
  sending = new Map();
  /** @type {import('node:sqlite').StatementSync | undefined} */
  activeLease;
  /** @param {import('node:sqlite').DatabaseSync} database @param {import('./outbox.mjs').Options} [options] */
  constructor(database, { pollIntervalMs = 2000, ...options } = {}) {
    super(database, transport, { pollIntervalMs, ...options });
  }
  // Disabling an agent clears its lease without passing through configure().
  // Maintenance already skips unchanged databases. Only look up active requests.
  cleanup() {
    for (const [principal, { lease, controller }] of this.sending) {
      this.activeLease ??= this.db.prepare(
        'SELECT 1 FROM native_wake_queue WHERE principal_id=? AND lease_id=?',
      );
      if (!this.activeLease.get(principal, lease)) controller.abort();
    }
    return Infinity;
  }
  /** @param {string} principal */
  async status(principal) {
    return this.statusPage([this.statusAgent(principal)]).get(principal);
  }
  /** Read just the display fields, even when a target or queue row is absent.
   * @param {WakeAgent[]} agents */
  statusPage(agents) {
    const rows = /** @type {QueueRow[]} */ (
      this.db
        .prepare(`SELECT a.value AS id,t.provider,t.revision,q.state,q.lease_id,q.lease_until,
        q.attempts,q.last_attempt_at,q.last_accepted_at,q.last_http_status,q.next_attempt_at
        FROM json_each(?) a LEFT JOIN native_wake_targets t ON t.principal_id=a.value
        LEFT JOIN native_wake_queue q ON q.principal_id=a.value`)
        .all(JSON.stringify(agents.map((a) => a.id)))
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return new Map(agents.map((agent) => [agent.id, this.describe(agent, byId.get(agent.id))]));
  }
  /** @param {WakeAgent} agent @param {QueueRow | undefined} row */
  describe(agent, row) {
    if (!row) throw new Error('Missing wake observation.');
    const { active, pending } = agent;
    const state = wakeState(agent, row);
    const { cooldownMs, perHour } = limits(row.provider ?? undefined);
    const connected = !!row.provider && !!active;
    const stamp = this.clock();
    return {
      supported: true,
      available_providers: WAKE_PROVIDERS,
      provider: row.provider,
      configured: !!row.provider,
      revision: row.revision ?? '0',
      automatic_wake: connected && !['failed', 'invalid'].includes(state),
      state,
      stalled: connected && this.stalled(agent, stamp),
      manual_retry_available: connected && pending > 0 && canRetry(row, state, stamp),
      pending_wake_count: pending,
      attempts: row.attempts ?? 0,
      last_attempt_at: row.last_attempt_at,
      last_accepted_at: row.last_accepted_at,
      last_http_status: row.last_http_status,
      next_attempt_at: nextAttempt(row, pending),
      cooldown_seconds: cooldownMs / 1000,
      max_attempts_per_hour: perHour,
      accepted_means:
        'The app accepted a wake request; messages remain pending until the agent acknowledges them.',
    };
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
  /** @param {string} principal @param {unknown} value A target, or null to disconnect. @param {(revision:string)=>void} [approve] */
  async configure(principal, value, approve) {
    const agent = this.requireAgent(principal);
    if (value !== null && !agent.active) throw new Error('Choose an enabled agent.');
    const target = value === null ? null : validateNativeWakeTarget(value),
      stamp = this.clock();
    const changed = tx(this.db, () => {
      const prior = this.db
        .prepare('SELECT provider,url,token,revision FROM native_wake_targets WHERE principal_id=?')
        .get(principal);
      approve?.(String(prior?.revision ?? '0'));
      if (sameTarget(target, prior)) return false;
      // Changing only the signing key does not reset a provider's wait.
      const sameUrl = Number(target?.url === prior?.url);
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
          cooldown_until=CASE WHEN ? THEN MAX(cooldown_until,retry_after) ELSE cooldown_until END,
          retry_after=CASE WHEN ? THEN retry_after ELSE 0 END,
          lease_id=NULL,lease_until=NULL,last_http_status=NULL,updated_at=excluded.updated_at`)
        .run(
          principal,
          target ? 'queued' : 'waiting_for_connection',
          target ? stamp : null,
          iso(stamp),
          principal,
          sameUrl,
          sameUrl,
        );
      return true;
    });
    if (changed) {
      // The old lease is invalid. Free its slot without waiting out the
      // callback timeout. The replacement still has to pass sendWindow.
      this.sending.get(principal)?.controller.abort();
      if (target) this.onMessage();
    }
    return this.status(principal);
  }
  /** @param {string} principal @param {(revision:string)=>void} [approve] */
  async retry(principal, approve) {
    const deadline = tx(this.db, () => {
      if (approve) {
        const target = this.db
          .prepare('SELECT revision FROM native_wake_targets WHERE principal_id=?')
          .get(principal);
        approve(String(target?.revision ?? '0'));
      }
      const stamp = this.clock();
      // An explicit new request may re-check accepted-but-unhandled mail. Repeated
      // clicks do not replace an active batch, skip its cooldown, or reset quotas.
      return this.db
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
        AND (native_wake_queue.lease_id IS NULL OR native_wake_queue.lease_until<=?)
      RETURNING next_attempt_at`)
        .get(
          principal,
          'wake_manual_' + randomUUID(),
          stamp,
          iso(stamp),
          principal,
          principal,
          principal,
          stamp,
        )?.next_attempt_at;
    });
    if (this.timer && typeof deadline === 'number') this.schedule(deadline);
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
    const request = this.wakeRequest(target, claim);
    const controller = new AbortController();
    this.sending.set(principal, { controller, lease: claim.lease });
    const attempt = await this.send(target.url, request, controller);
    if (this.sending.get(principal)?.controller === controller) this.sending.delete(principal);
    const current = /** @type {QueueRow | undefined} */ (
      this.db
        .prepare(`SELECT q.* FROM native_wake_queue q JOIN principals p ON p.id=q.principal_id
      JOIN native_wake_targets c ON c.principal_id=q.principal_id WHERE q.principal_id=? AND q.lease_id=? AND c.revision=? AND p.active=1`)
        .get(principal, claim.lease, record.revision)
    );
    if (!current) return;
    if (target.provider === 'claude' && attempt.status === null) {
      failLeasedBatch(this, current, { claim, attempt, stamp: this.clock() });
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
  /** @param {Pick<import('./wake-target.mjs').WakeTarget, 'provider' | 'token'>} target @param {WakeClaim} batch @returns {RequestInit} */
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

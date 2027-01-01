// @ts-check
// Signed verification requests and durable inbox notifications. Retry the exact event bytes until
// accepted or retired, and check authorization again before recording a response.
import { randomUUID } from 'node:crypto';
import { EVENT, signedHeaders } from './mcp-event-protocol.mjs';
import { ignoredWriteCount, tx } from './sqlite.mjs';
import { LEASE_MS, MAX_ATTEMPTS, Outbox, WINDOW_MS } from './outbox.mjs';
/**
 * @typedef {import('./outbox.mjs').QueueRow} QueueRow
 * @typedef {{ principal_id: string, binding_kind: string, binding_id: string, origin: string }} Binding
 * @typedef {{ id: string, seq: number, created_at: string }} Latest
 * @typedef {{ seq: number, latest: Latest }} Batch
 * @typedef {{ eventId: string, eventBody: string }} Event
 */
export const COOLDOWN = 2000;
export const MAX_DELIVERIES = 120;
export const MAX_SUBSCRIPTIONS = 8;
/** @param {number | string | null | undefined} value */
export const iso = (value) => (value == null ? null : new Date(value).toISOString());
// Any 2xx accepts an event. Blocked, invalid or oversized deliveries fail at once.
/** @type {import('./outbox.mjs').Transport} */
const transport = {
  table: 'mcp_event_queue',
  key: 'subscription_id',
  subscriptions: {
    maxPerAgent: MAX_SUBSCRIPTIONS,
    principal: '(SELECT principal_id FROM mcp_event_subscriptions WHERE id=subscription_id)',
  },
  clears: 'batch_seq=NULL,event_id=NULL,event_body=NULL',
  deferred: 'mcp_event_dispatch_deferred',
  timeoutMs: 10000,
  time: (stamp) => stamp,
  accepted: (status) => status !== null && status >= 200 && status < 300,
  delay: (attempts) =>
    /** @type {number} */ ([2000, 10000, 30000, 120000, 300000][Math.min(attempts - 1, 4)]),
  terminal: (error) =>
    ['destination_blocked', 'invalid_request', 'response_too_large'].includes(
      /** @type {any} */ (error)?.code,
    ),
};

/** @param {Latest} latest @param {number} count @returns {Event} */
function newEvent(latest, count) {
  const eventId = 'evt_' + randomUUID().replaceAll('-', '');
  const eventBody = JSON.stringify({
    eventId,
    name: EVENT,
    timestamp: latest.created_at,
    data: {
      pending_count: count,
      latest_message_id: latest.id,
      latest_sequence: latest.seq,
    },
    cursor: null,
  });
  return { eventId, eventBody };
}

/**
 * @param {QueueRow} row
 * @param {{ authorized: boolean, active: boolean, pending: number }} view
 */
function subscriptionState(row, { authorized, active, pending }) {
  if (!authorized) return 'revoked';
  if (!active) return 'expired';
  if (!pending) return 'idle';
  return row.state ?? 'idle';
}

export class McpEventDelivery extends Outbox {
  /**
   * Verification POSTs a challenge signed with the new secret only, and reads the echo. The
   * fetcher applies the time limit; the controller lets close() stop it.
   * @param {{ id: string, url: string, secret: string }} subscription @param {string} body @param {string} eventId
   */
  async requestVerification(subscription, body, eventId) {
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      return await this.fetcher(subscription.url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: signedHeaders(
          {
            id: eventId,
            subscriptionId: subscription.id,
            secret: subscription.secret,
            previous: null,
            body,
          },
          this.clock(),
        ),
        body,
      });
    } finally {
      this.controllers.delete(controller);
    }
  }
  /** @param {import('node:sqlite').DatabaseSync} database @param {import('./outbox.mjs').Options} [options] */
  constructor(database, options = {}) {
    super(database, transport, options);
    this.batchVersion = database.prepare(
      "SELECT (total_changes()-?) || '/' || data_version AS version FROM pragma_data_version",
    );
  }
  /** @type {import('node:sqlite').StatementSync | undefined} */
  grantCheck;
  /** @type {import('node:sqlite').StatementSync | undefined} */
  tokenCheck;
  /**
   * Whether the grant or access key behind a binding (or a subscription row's) is still valid
   * for an active agent.
   * @param {Binding | QueueRow} binding
   */
  authorized(binding) {
    const stamp = iso(this.clock());
    // Compile once per service, but check the live binding and time on every use.
    if (binding.binding_kind === 'grant') {
      this.grantCheck ??= this.db.prepare(`SELECT 1 FROM mcp_oauth_grants g
      JOIN principals p ON p.id=g.principal_id JOIN tokens parent ON parent.id=g.parent_token_id
      WHERE g.id=? AND g.principal_id=? AND g.resource=? AND g.revoked_at IS NULL AND g.expires_at>?
      AND p.active=1 AND p.kind='agent' AND parent.principal_id=p.id AND parent.kind='access' AND parent.revoked_at IS NULL
      AND (parent.expires_at IS NULL OR parent.expires_at>?)`);
      return !!this.grantCheck.get(
        binding.binding_id,
        binding.principal_id,
        binding.origin + '/mcp',
        stamp,
        stamp,
      );
    }
    this.tokenCheck ??= this.db
      .prepare(`SELECT 1 FROM tokens t JOIN principals p ON p.id=t.principal_id
      WHERE t.id=? AND t.principal_id=? AND t.kind='access' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>?)
      AND p.active=1 AND p.kind='agent' AND (t.parent_id IS NULL OR EXISTS(SELECT 1 FROM tokens parent
        WHERE parent.id=t.parent_id AND parent.principal_id=p.id AND parent.revoked_at IS NULL AND (parent.expires_at IS NULL OR parent.expires_at>?)))`);
    return !!this.tokenCheck.get(binding.binding_id, binding.principal_id, stamp, stamp);
  }
  /**
   * Why a subscription can no longer deliver, or null while it can.
   * @param {QueueRow} row @param {number} stamp
   */
  ended(row, stamp) {
    return row.expires_at <= stamp ? 'expired' : this.authorized(row) ? null : 'revoked';
  }
  /** @param {string} principal @param {number} [through] */
  latestPending(principal, through = Number.MAX_SAFE_INTEGER) {
    return /** @type {Latest | undefined} */ (
      this.db
        .prepare(`SELECT m.id,m.seq,m.created_at FROM deliveries d JOIN messages m ON m.seq=d.message_seq
      WHERE d.recipient_id=? AND d.acked_at IS NULL AND d.wake_requested=1 AND d.message_seq<=? ORDER BY d.message_seq DESC LIMIT 1`)
        .get(principal, through)
    );
  }
  /** @type {Map<string, {controller: AbortController, revision: string, principal: string}>} */
  sending = new Map();
  // When due subscriptions compete for slots, give each agent a turn before
  // starting its next callback. Stable sorting keeps deadline order within a turn.
  /** @param {QueueRow[]} rows */
  prioritize(rows) {
    const counts = new Map();
    const reserve = (/** @type {string} */ principal) => {
      const count = counts.get(principal) ?? 0;
      counts.set(principal, count + 1);
      return count;
    };
    for (const { principal } of this.sending.values()) reserve(principal);
    return rows
      .map((row) => ({ row, rank: reserve(row.principal_id) }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ row }) => row);
  }
  /** @type {import('node:sqlite').StatementSync | undefined} */
  activeSubscription;
  /** Stop a removed subscription or an obsolete signing key. @param {string} id @param {string} [liveRevision] */
  cancelDelivery(id, liveRevision) {
    const active = this.sending.get(id);
    if (active && active.revision !== liveRevision) active.controller.abort();
  }
  // Expired or revoked connections must not reserve callback identities or
  // exhaust the small per-agent quota forever. Never evict a valid owner.
  /** @param {string} principal @param {number} stamp */
  evictEnded(principal, stamp) {
    let active = 0;
    for (const row of /** @type {QueueRow[]} */ (
      this.db
        .prepare(
          `SELECT * FROM mcp_event_subscriptions WHERE principal_id=? LIMIT ${MAX_SUBSCRIPTIONS}`,
        )
        .all(principal)
    ))
      if (this.ended(row, stamp)) {
        this.db.prepare('DELETE FROM mcp_event_subscriptions WHERE id=?').run(row.id);
        this.cancelDelivery(row.id);
      } else active++;
    return active;
  }
  // A token, parent or grant can expire before its subscription without any
  // database write. Recheck only in-flight deliveries outside the cleanup cache.
  /** @param {number} stamp */
  maintain(stamp) {
    for (const [id, { controller, revision }] of this.sending) {
      if (controller.signal.aborted) continue;
      this.activeSubscription ??= this.db
        .prepare(`SELECT principal_id,binding_kind,binding_id,origin,expires_at
        FROM mcp_event_subscriptions WHERE id=? AND revision=?`);
      const current = this.activeSubscription.get(id, revision);
      if (!current || this.ended(current, stamp)) controller.abort();
    }
    super.maintain(stamp);
  }
  /** @param {number} stamp */
  cleanup(stamp) {
    const row = this.db
      .prepare('SELECT MIN(previous_secret_until) AS expiry FROM mcp_event_subscriptions')
      .get();
    const expiry = Number(row?.expiry ?? Infinity);
    if (expiry > stamp) return expiry;
    this.write(
      'UPDATE mcp_event_subscriptions SET previous_secret=NULL,previous_secret_until=NULL WHERE previous_secret_until<=?',
      stamp,
    );
    return expiry;
  }
  /** @type {Set<string>} */
  stoppedSubscriptions = new Set();
  /** Expiration can happen after the final accepted event, with no further dispatch.
   * @param {number} stamp */
  checkHealth(stamp) {
    const current = new Set();
    const rows = this.db
      .prepare(`SELECT id,principal_id,binding_kind,binding_id,origin,expires_at
      FROM mcp_event_subscriptions s WHERE EXISTS(SELECT 1 FROM deliveries
        WHERE recipient_id=s.principal_id AND acked_at IS NULL AND wake_requested=1)`)
      .all();
    for (const row of rows) {
      const reason = this.ended(row, stamp);
      if (!reason) continue;
      const id = String(row.id);
      current.add(id);
      if (!this.stoppedSubscriptions.has(id))
        console.warn(
          JSON.stringify({
            code: 'wake_delivery_stopped',
            transport: this.transport.table,
            principal_id: row.principal_id,
            reason,
          }),
        );
    }
    this.stoppedSubscriptions = current;
  }
  /** @param {string} id */
  async dispatch(id) {
    if (this.stopped) return;
    const stamp = this.clock(),
      row = /** @type {QueueRow | undefined} */ (
        this.db
          .prepare(
            'SELECT s.*,q.* FROM mcp_event_subscriptions s JOIN mcp_event_queue q ON q.subscription_id=s.id WHERE s.id=?',
          )
          .get(id)
      );
    if (!this.due(row, stamp)) return;
    const batch = this.pendingBatch(row, stamp);
    if (
      !batch ||
      this.handlingPrevious(row, row.principal_id, stamp) ||
      !this.withinQuota(row, stamp)
    )
      return;
    const event = this.eventFor(row, batch);
    /** @type {import('./outbox.mjs').Claim} */
    const claim = {
      lease: this.leaseAttempt(row, { batchSeq: batch.seq, ...event }, stamp),
      batchSeq: batch.seq,
    };
    const controller = new AbortController();
    this.sending.set(id, { controller, revision: row.revision, principal: row.principal_id });
    try {
      const attempt = await this.deliver(row, event, controller);
      this.recordAttempt(row, claim, attempt);
    } finally {
      this.sending.delete(id);
    }
  }
  /**
   * Find the newest pending message within the claimed batch or all pending mail.
   * Keep the claimed sequence even if that message has been handled. Return null
   * for ended or idle subscriptions, retired batches and exhausted attempts.
   * @param {QueueRow} row @param {number} stamp @returns {Batch | null}
   */
  pendingBatch(row, stamp) {
    const ended = this.ended(row, stamp);
    if (ended) {
      this.stop(row, ended, stamp);
      return null;
    }
    const latest = this.latestInBatch(row, stamp, (through) =>
      this.latestPending(row.principal_id, through),
    );
    if (!latest) return null;
    const seq = row.batch_seq ?? latest.seq;
    if (row.attempts >= MAX_ATTEMPTS) {
      this.fail(row, seq, stamp);
      return null;
    }
    return { seq, latest };
  }
  // Each subscription gets its own event. Reuse only the last count while
  // the recipient, sequence boundary and committed data are unchanged.
  /** @type {{principal:string, seq:number, version:string, count:number}|undefined} */
  lastCount;
  /** @param {string} principal @param {number} seq */
  batchCount(principal, seq) {
    const version = this.db.isTransaction
      ? null
      : this.batchVersion.get(ignoredWriteCount(this.db))?.version;
    const saved = this.lastCount;
    if (saved && saved.version === version && saved.principal === principal && saved.seq === seq)
      return saved.count;
    const count = this.pendingWake(principal, 'count', seq) ?? 0;
    if (typeof version === 'string') this.lastCount = { principal, seq, version, count };
    return count;
  }
  /** @param {QueueRow} row @param {Batch} batch @returns {Event} */
  eventFor(row, { seq, latest }) {
    // Only a first, explicit rate-limit rejection rules out an earlier acceptance.
    const saved = row.event_body ? { eventId: row.event_id, eventBody: row.event_body } : null;
    const firstRejected = row.attempts === 1 && row.last_http_status === 429;
    if (saved && !firstRejected) return saved;

    // Count only the claimed batch. A changed snapshot gets its own ID.
    const count = this.batchCount(row.principal_id, seq);
    if (saved && JSON.parse(saved.eventBody).data.pending_count === count) return saved;
    return newEvent(latest, count);
  }
  /**
   * Whether the hourly quota and cooldown allow a send now; otherwise defers the row.
   * @param {QueueRow} row @param {number} stamp
   */
  withinQuota(row, stamp) {
    const quota =
      /** @type {{ delivery_window_start: number, delivery_attempts: number } | undefined} */ (
        this.db.prepare('SELECT * FROM mcp_event_limits WHERE principal_id=?').get(row.principal_id)
      );
    if (!quota) return false;
    if (
      Math.abs(stamp - quota.delivery_window_start) < WINDOW_MS &&
      quota.delivery_attempts >= MAX_DELIVERIES
    ) {
      this.defer(
        row,
        { state: 'rate_limited', until: quota.delivery_window_start + WINDOW_MS },
        stamp,
      );
      return false;
    }
    if (row.cooldown_until > stamp) {
      this.defer(row, { state: null, until: row.cooldown_until }, stamp);
      return false;
    }
    return true;
  }
  /**
   * Leases the row for one attempt and counts it against the hourly quota. Unconditional: the
   * caller checked the row is due, so this always returns the new lease (unlike the wake
   * dispatcher's claimIfCurrent(), which can lose).
   * @param {QueueRow} row @param {{ batchSeq: number } & Event} event @param {number} stamp
   * @returns {string}
   */
  leaseAttempt(row, { batchSeq, eventId, eventBody }, stamp) {
    if (row.event_id === eventId)
      console.warn(
        JSON.stringify({
          code: 'wake_redelivery',
          principal_id: row.principal_id,
          attempt: row.attempts + 1,
        }),
      );
    const lease = randomUUID();
    tx(this.db, () => {
      this.write(
        `UPDATE mcp_event_queue SET state='sending',batch_seq=?,event_id=?,event_body=?,attempts=attempts+1,
        lease_id=?,lease_until=?,next_attempt_at=?,last_attempt_at=?,last_http_status=NULL,cooldown_until=?,updated_at=? WHERE subscription_id=?`,
        batchSeq,
        eventId,
        eventBody,
        lease,
        stamp + LEASE_MS,
        stamp + LEASE_MS,
        stamp,
        stamp + COOLDOWN,
        stamp,
        row.id,
      );
      this.write(
        `UPDATE mcp_event_limits SET delivery_window_start=CASE WHEN ABS(?1-delivery_window_start)>=?2 THEN ?1 ELSE delivery_window_start END,
        delivery_attempts=CASE WHEN ABS(?1-delivery_window_start)>=?2 THEN 1 ELSE delivery_attempts+1 END WHERE principal_id=?3`,
        stamp,
        WINDOW_MS,
        row.principal_id,
      );
    });
    return lease;
  }
  // During a rotation, events carry signatures with both the new and the previous secret.
  /** @param {QueueRow} row @param {Event} event @param {AbortController} controller */
  deliver(row, { eventId, eventBody }, controller) {
    const sent = this.clock(),
      previous = row.previous_secret_until > sent ? row.previous_secret : null;
    return this.send(
      row.url,
      {
        redirect: 'error',
        headers: signedHeaders(
          { id: eventId, subscriptionId: row.id, secret: row.secret, previous, body: eventBody },
          sent,
        ),
        body: eventBody,
      },
      controller,
    );
  }
  /**
   * Records the attempt while the row still holds the lease (Outbox.settle), or ends a
   * subscription that lapsed meanwhile. Does nothing once the lease or revision changed.
   * @param {QueueRow} row @param {import('./outbox.mjs').Claim} claim
   * @param {import('./outbox.mjs').Attempt} attempt
   */
  recordAttempt(row, claim, attempt) {
    const finished = this.clock(),
      current = /** @type {QueueRow | undefined} */ (
        this.db
          .prepare(`SELECT s.*,q.* FROM mcp_event_subscriptions s JOIN mcp_event_queue q ON q.subscription_id=s.id
      WHERE s.id=? AND s.revision=? AND q.lease_id=?`)
          .get(row.id, row.revision, claim.lease)
      );
    if (!current) return;
    const lapsed = this.ended(current, finished);
    if (lapsed)
      this.write(
        'UPDATE mcp_event_queue SET state=?,retry_after=MAX(retry_after,?),next_attempt_at=NULL,lease_id=NULL,lease_until=NULL WHERE subscription_id=? AND lease_id=?',
        lapsed,
        attempt.retryAfter,
        row.id,
        claim.lease,
      );
    else this.settle(current, claim, attempt);
  }
  /**
   * @param {QueueRow} row
   * @param {import('./outbox.mjs').WakeAgent} agent
   * @param {number} stamp
   */
  subscriptionStatus(row, agent, stamp) {
    const { pending } = agent;
    const authorized = !!agent.active && this.authorized(row);
    const active = authorized && row.expires_at > stamp;
    const state = subscriptionState(row, { authorized, active, pending });
    return {
      id: row.id,
      state,
      active,
      expires_at: iso(row.expires_at),
      pending_count: pending,
      last_attempt_at: iso(row.last_attempt_at),
      last_accepted_at: iso(row.last_accepted_at),
      last_http_status: row.last_http_status ?? null,
      next_attempt_at: active && pending ? iso(row.next_attempt_at) : null,
      stalled: active && this.stalled(agent, stamp),
      attempts: row.attempts ?? 0,
    };
  }
}

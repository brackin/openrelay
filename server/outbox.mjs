// @ts-check
// One outbox engine for webhook signals (Grok Bot native wake and MCP inbox.ready
// events). A timer picks due queue rows; each transport checks and claims its row
// under a lease, and the engine sends it with a timeout, then records acceptance,
// a retry with backoff, or a final failure. Callback URLs go through webhook-fetch.mjs.
import { webhookFetch } from './webhook-fetch.mjs';
import { ignoreInternalWrites } from './sqlite.mjs';
import { failLeasedBatch, wakeSettlementSql } from './wake-settlement.mjs';

export const MAX_ATTEMPTS = 5;
export const COALESCE_MS = 1000;
export const LEASE_MS = 30000;
const MAX_IN_FLIGHT = 4;
// Acceptance ends the HTTP lease, not the agent's turn. Bound how long a stalled
// worker can delay a later batch. Never extend this deadline as mail arrives.
const HANDLING_MS = 45000;
export const WINDOW_MS = 3600000;
// The longest wait a provider may ask for with Retry-After.
export const MAX_DEFER_MS = 86400000;
export const activeStates = ['queued', 'sending', 'retrying', 'rate_limited'];

/**
 * @typedef {{ status: number | null, retryAfter: number, error: unknown }} Attempt
 * @typedef {{ [column: string]: any }} QueueRow
 * @typedef {{
 *   table: string, key: string, clears: string, deferred: string, timeoutMs: number,
 *   subscriptions?: { maxPerAgent: number, principal: string },
 *   time: (ms: number) => string | number,
 *   accepted: (status: number | null) => boolean,
 *   delay: (attempts: number) => number,
 *   terminal: (error: unknown) => boolean,
 * }} Transport
 * @typedef {{ fetcher?: typeof webhookFetch, clock?: () => number, pollIntervalMs?: number }} Options
 * @typedef {{ state: string | null, until: number }} Deferral
 * @typedef {{ lease: string, batchSeq: number }} Claim
 * @typedef {{ id: string, active: number, pending: number, oldest: string | null }} WakeAgent
 */

/** A durable software queue. Its timer never invokes a model, polls an inbox or acknowledges mail. */
export class Outbox {
  /** @param {import('node:sqlite').DatabaseSync} database @param {Transport} transport @param {Options} options */
  constructor(
    database,
    transport,
    { fetcher = webhookFetch, clock = Date.now, pollIntervalMs = 1000 },
  ) {
    this.db = database;
    this.transport = transport;
    this.fetcher = fetcher;
    this.clock = clock;
    this.revision = database.prepare(
      "SELECT total_changes() || '/' || data_version AS version FROM pragma_data_version",
    );
    const { table, key, subscriptions } = transport;
    // See past a full set of subscriptions for each busy agent, plus one
    // more row to detect a backlog. Native targets have one key per agent.
    const limit = MAX_IN_FLIGHT * (subscriptions?.maxPerAgent ?? 1) + 1;
    const due = `SELECT ${key},next_attempt_at FROM ${table} WHERE state IN ('queued','sending','retrying','rate_limited')
      AND next_attempt_at<=? AND (lease_id IS NULL OR lease_until<=?) ORDER BY next_attempt_at,${key} LIMIT ${limit}`;
    // Apply the bound before looking up the owners of the candidate callbacks.
    this.dueRows = database.prepare(
      subscriptions
        ? `SELECT due.*,${subscriptions.principal} AS principal_id FROM (${due}) due ORDER BY next_attempt_at,${key}`
        : due,
    );
    this.releaseHandled = database.prepare(
      wakeSettlementSql(transport) + ' RETURNING next_attempt_at',
    );
    /** @type {{version: string, at: number, until: number} | null} */
    this.lastMaintenance = null;
    this.nextHealthCheck = clock() + 60000;
    this.pollIntervalMs = Math.max(100, pollIntervalMs);
    this.nextPoll = 0;
    this.safetyPoll = 0;
    /** @type {NodeJS.Timeout | null} */ this.timer = null;
    /** @type {Map<string, Promise<void>>} */ this.inFlight = new Map();
    this.backlog = false;
    this.stopped = false;
    /** @type {Set<AbortController>} */ this.controllers = new Set();
  }
  /** @param {string} principal */
  requireAgent(principal) {
    const agent = /** @type {{ active: number } | undefined} */ (
      this.db.prepare("SELECT active FROM principals WHERE id=? AND kind='agent'").get(principal)
    );
    if (!agent) throw new Error('Agent not found.');
    return agent;
  }

  // Standalone status uses the same fields as the owner's batched observation.
  /** @param {string} id @param {number} [through] @returns {WakeAgent} */
  statusAgent(id, through) {
    const { active } = this.requireAgent(id);
    const pending = this.pendingWake(id, 'count', through) ?? 0;
    const oldest =
      pending &&
      this.db
        .prepare(`SELECT m.created_at FROM messages m WHERE seq=(
      SELECT message_seq FROM deliveries WHERE recipient_id=? AND acked_at IS NULL
      AND wake_requested=1 ORDER BY message_seq LIMIT 1)`)
        .get(id);
    return { id, active, pending, oldest: oldest ? String(oldest.created_at) : null };
  }
  // Fresh acceptances, retries and quiet FYIs must not restart this clock.
  /** @param {WakeAgent} agent @param {number} stamp */
  stalled(agent, stamp) {
    return agent.pending > 0 && agent.oldest !== null && Date.parse(agent.oldest) <= stamp - 300000;
  }

  /** Only unacknowledged deliveries that requested a wake, optionally through a claimed batch.
   * An empty batch has a count of zero and a null latest sequence.
   * @param {string} principal @param {'count' | 'latest'} metric @param {number} [through] */
  pendingWake(principal, metric, through) {
    const field = metric === 'count' ? 'COUNT(*)' : 'MAX(message_seq)';
    const sql = `SELECT ${field} AS value FROM deliveries
      WHERE recipient_id=? AND acked_at IS NULL AND wake_requested=1`;
    const row =
      through === undefined
        ? this.db.prepare(sql).get(principal)
        : this.db.prepare(sql + ' AND message_seq<=?').get(principal, through);
    if (row?.value === null || typeof row?.value === 'number') return row.value;
    throw new Error('Invalid pending delivery result.');
  }

  /**
   * Find pending work newer than the last accepted wake, within the claimed batch.
   * Native wakes need just a sequence. MCP events also need the message ID and timestamp.
   * @template {{ seq: number }} T
   * @param {QueueRow} row @param {number} stamp
   * @param {(through?: number) => T | undefined} lookup
   * @returns {T | null}
   */
  latestInBatch(row, stamp, lookup) {
    const pending = lookup();
    if (!pending || pending.seq <= row.accepted_seq) {
      this.stop(row, 'idle', stamp);
      return null;
    }
    if (row.batch_seq == null || pending.seq <= row.batch_seq) return pending;
    // Newer mail waits for its own batch. An earlier accepted wake still awaiting
    // an ACK cannot keep an otherwise handled batch alive.
    const latest = lookup(row.batch_seq);
    if (!latest || latest.seq <= row.accepted_seq) {
      this.retire(row, stamp);
      return null;
    }
    return latest;
  }

  start() {
    if (this.timer || this.stopped) return;
    const now = this.clock();
    // Persisted work may already be due when the server starts.
    const first = this.safetyPoll === 0;
    // A hint can fire while the queue is busy. It must not push back the
    // scheduled poll, even when no slot is free for the newly due message.
    if (this.safetyPoll <= now || this.safetyPoll > now + this.pollIntervalMs)
      this.safetyPoll = now + this.pollIntervalMs;
    this.schedule(first ? now : this.safetyPoll);
  }
  /** A committed message may be due before the next safety poll. Never postpone an earlier check. */
  onMessage() {
    if (this.timer) this.schedule(this.clock());
  }
  // Settlement is a hint after commit. A partial ACK cannot release a batch.
  // Leave claims and event identity to the normal guarded dispatch path.
  /** @param {string} principal */
  onSettlement(principal) {
    const now = this.clock();
    const rows = this.releaseHandled.all({ principal, now, updated: this.transport.time(now) });
    if (!rows.length) return;
    ignoreInternalWrites(this.db, rows.length);
    if (this.timer) for (const row of rows) this.schedule(Number(row.next_attempt_at));
  }
  /** @param {number} at */
  schedule(at) {
    // SQLite deadlines use wall time. Compare armed timers by elapsed time
    // so a clock correction cannot leave new mail behind a long safety poll.
    const delay = Math.max(1, at - this.clock());
    const due = performance.now() + delay;
    if (this.stopped || (this.timer && this.nextPoll <= due)) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextPoll = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.start();
      this.poll();
    }, delay);
    this.timer.unref();
  }
  poll() {
    // Storage and provider errors must never put private configuration in logs.
    void this.runOnce().catch(() =>
      console.warn(JSON.stringify({ code: this.transport.deferred })),
    );
  }
  // Share one follow-up between slots released in the same turn. Manual runs
  // process one batch. A storage failure waits for the ordinary safety poll.
  refill() {
    if (!this.timer || !this.backlog || this.stopped) return;
    this.backlog = false;
    setImmediate(() => this.poll()).unref();
  }
  async close() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled(this.inFlight.values());
  }
  /** Each tick can fill spare slots while a slower recipient is still responding. */
  async runOnce() {
    // Start on a later turn, so a close() in the same turn sees no started callback.
    await Promise.resolve();
    if (this.stopped) return;
    this.tick();
    const completed = await Promise.allSettled(this.inFlight.values());
    const failed = completed.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  /** @param {QueueRow[]} rows */
  prioritize(rows) {
    return rows;
  }
  tick() {
    const stamp = this.clock(),
      { key } = this.transport;
    this.checkHealthIfDue(stamp);
    this.maintain(stamp);
    this.backlog = this.inFlight.size >= MAX_IN_FLIGHT;
    if (this.backlog) return;
    // Look ahead one poll in the existing indexed scan. A timer can fire early, or
    // another agent's deadline may fall between this tick and the safety poll.
    const rows = this.dueRows.all(this.timer ? stamp + this.pollIntervalMs : stamp, stamp);
    const due = rows.filter((row) => Number(row.next_attempt_at) <= stamp);
    const next = rows[due.length];
    if (this.timer && next) this.schedule(Number(next.next_attempt_at));
    // Reserve each key before dispatch. A settings change can replace a lease
    // while a request is still in flight. The new target waits for its own slot.
    const candidates = due.length + this.inFlight.size > MAX_IN_FLIGHT ? this.prioritize(due) : due;
    for (const row of candidates) {
      const id = String(row[key]);
      if (this.inFlight.has(id)) {
        this.backlog = true;
        continue;
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT) {
        this.backlog = true;
        break;
      }
      const job = Promise.resolve()
        .then(() => this.dispatch(id))
        .then(() => this.refill())
        .finally(() => {
          this.inFlight.delete(id);
        });
      this.inFlight.set(id, job);
    }
  }
  // Idle polls still look for due work. Only repeat the full-table checks after
  // a write (including queue bookkeeping), a clock correction or a cleanup deadline.
  /** @param {number} stamp */
  maintain(stamp) {
    const version = this.db.isTransaction ? null : this.revision.get()?.version;
    const previous = this.lastMaintenance;
    if (previous && previous.version === version && stamp >= previous.at && stamp < previous.until)
      return;
    const until = this.cleanup(stamp);
    this.forgetFuture(stamp);
    if (!previous)
      this.write(wakeSettlementSql(this.transport, true), {
        now: stamp,
        updated: this.transport.time(stamp),
      });
    // Sample before the writes so a change made here causes a fresh check next time.
    this.lastMaintenance = typeof version === 'string' ? { version, at: stamp, until } : null;
  }
  /** @param {number} _stamp */
  cleanup(_stamp) {
    return Infinity;
  }
  /** @param {number} stamp */
  checkHealthIfDue(stamp) {
    if (stamp < this.nextHealthCheck && this.nextHealthCheck <= stamp + 60000) return;
    this.nextHealthCheck = stamp + 60000;
    try {
      this.checkHealth(stamp);
    } catch {
      console.warn(
        JSON.stringify({ code: 'wake_health_unavailable', transport: this.transport.table }),
      );
    }
  }
  /** @param {number} _stamp */
  checkHealth(_stamp) {}
  /**
   * A clock corrected backwards leaves times no attempt could have set. Without this, the row
   * would wait until the wrong time comes around. @param {number} stamp
   */
  forgetFuture(stamp) {
    const { table } = this.transport;
    // A provider can defer even the next distinct event after a final 429 or 503.
    this.write(
      `UPDATE ${table} SET cooldown_until=MIN(cooldown_until,:now),lease_until=MIN(lease_until,:now),
      retry_after=MIN(retry_after,:now),next_attempt_at=MIN(next_attempt_at,:now)
      WHERE retry_after>:latest OR cooldown_until>CASE WHEN cooldown_until=retry_after THEN :latest ELSE :soon END
      OR lease_until>:soon OR next_attempt_at>CASE WHEN state='retrying' OR next_attempt_at=retry_after THEN :latest ELSE :soon END`,
      { now: stamp, soon: stamp + WINDOW_MS, latest: stamp + MAX_DEFER_MS },
    );
  }
  /** @param {string} _id @returns {Promise<void>} */
  async dispatch(_id) {
    throw new Error('A transport dispatches its own rows.');
  }
  /**
   * A row ready for an attempt: in an active state, due and not leased.
   * @param {QueueRow | undefined} row @param {number} stamp @returns {row is QueueRow}
   */
  due(row, stamp) {
    return (
      !!row &&
      activeStates.includes(row.state) &&
      row.next_attempt_at <= stamp &&
      !(row.lease_id && row.lease_until > stamp)
    );
  }
  /** Records a queue-only write without busting workspace read summaries.
   * @param {string} sql @param {...any} params */
  write(sql, ...params) {
    const result = this.db.prepare(sql).run(...params);
    ignoreInternalWrites(this.db, Number(result.changes));
    return result;
  }
  // The due scan ran before dispatch. A single-row update can now create an
  // earlier deadline. Use SQLite's actual result so a lost lease or an idle
  // row cannot arm a timer, and leave manual drains unscheduled.
  /** @param {string} sql @param {...any} params */
  writeDeadline(sql, ...params) {
    const row = this.db.prepare(sql + ' RETURNING next_attempt_at').get(...params);
    if (!row) return;
    ignoreInternalWrites(this.db, 1);
    const at = row.next_attempt_at;
    if (this.timer && typeof at === 'number' && Number.isFinite(at)) this.schedule(at);
  }
  /** Ends the current batch in a resting state, unless another worker holds the row. @param {QueueRow} row @param {string} state @param {number} stamp */
  stop(row, state, stamp) {
    const { table, key, clears, time } = this.transport;
    this.write(
      `UPDATE ${table} SET state=?,next_attempt_at=NULL,lease_id=NULL,lease_until=NULL,${clears},updated_at=?
      WHERE ${key}=? AND target_seq=? AND (lease_id IS NULL OR lease_until<=?)`,
      state,
      time(stamp),
      row[key],
      row.target_seq,
      stamp,
    );
  }
  /** A recovered, uncertain batch was handled elsewhere: give newer mail a fresh event without retrying the old one. Keep the quota and cooldown. @param {QueueRow} row @param {number} stamp */
  retire(row, stamp) {
    const { table, key, clears, time } = this.transport;
    this.writeDeadline(
      `UPDATE ${table} SET ${clears},attempts=0,state='queued',next_attempt_at=MAX(?,cooldown_until,retry_after),lease_id=NULL,lease_until=NULL,updated_at=?
      WHERE ${key}=? AND event_id IS ? AND batch_seq IS ? AND (lease_id IS NULL OR lease_until<=?)`,
      stamp,
      time(stamp),
      row[key],
      row.event_id,
      row.batch_seq,
      stamp,
    );
  }
  /** Gives up on a batch. Mail that arrived after it still gets its own event. @param {QueueRow} row @param {number} batchSeq @param {number} stamp */
  fail(row, batchSeq, stamp) {
    console.warn(
      JSON.stringify({
        code: 'wake_delivery_stopped',
        transport: this.transport.table,
        principal_id: row.principal_id,
        attempts: row.attempts,
      }),
    );
    if ((this.pendingWake(row.principal_id, 'latest') ?? 0) > batchSeq) this.retire(row, stamp);
    else this.stop(row, 'failed', stamp);
  }
  /**
   * A fresh event can otherwise start a second worker on the same unhandled inbox.
   * Only hold a follow-up while an accepted delivery is actually outstanding.
   * Keep the durable intent queued, rechecking ACKs without polling the host.
   * @param {QueueRow} row @param {string} principal @param {number} stamp
   */
  handlingPrevious(row, principal, stamp) {
    if (!row.accepted_seq || row.batch_seq != null || row.last_accepted_at == null) return false;
    const accepted =
      typeof row.last_accepted_at === 'number'
        ? row.last_accepted_at
        : Date.parse(row.last_accepted_at);
    const deadline = accepted + HANDLING_MS;
    if (!Number.isFinite(deadline) || stamp < accepted || stamp >= deadline) return false;
    const outstanding = this.db
      .prepare(
        `SELECT 1 FROM deliveries WHERE recipient_id=? AND acked_at IS NULL AND wake_requested=1
        AND message_seq>? AND message_seq<=? LIMIT 1`,
      )
      .get(principal, row.previous_accepted_seq, row.accepted_seq);
    if (!outstanding) return false;
    this.defer(row, { state: null, until: Math.min(deadline, stamp + COALESCE_MS) }, stamp);
    return true;
  }
  /** Moves the next attempt, and sets a state when given one, unless another worker holds the row. @param {QueueRow} row @param {Deferral} deferral @param {number} stamp */
  defer(row, { state, until }, stamp) {
    const { table, key, time } = this.transport;
    this.writeDeadline(
      `UPDATE ${table} SET state=COALESCE(?,state),next_attempt_at=?,lease_id=NULL,lease_until=NULL,updated_at=?
      WHERE ${key}=? AND (lease_id IS NULL OR lease_until<=?)`,
      state,
      until,
      time(stamp),
      row[key],
      stamp,
    );
  }
  /**
   * POSTs one claimed signal with the transport's timeout. Never throws and never
   * logs: a provider may echo credentials in errors or responses.
   * @param {string} url @param {RequestInit} init @param {AbortController} [controller]
   * @returns {Promise<Attempt>}
   */
  async send(url, init, controller = new AbortController()) {
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.transport.timeoutMs);
    timer.unref();
    /** @type {Attempt} */ const attempt = { status: null, retryAfter: 0, error: null };
    try {
      const response = await this.fetcher(url, {
        ...init,
        method: 'POST',
        headersOnly: true,
        signal: controller.signal,
      });
      attempt.status = response.status;
      if ([429, 503].includes(response.status)) {
        const header = response.headers.get('Retry-After');
        const parsed =
          header &&
          (/^\d+$/.test(header) ? this.clock() + Number(header) * 1000 : Date.parse(header));
        if (typeof parsed === 'number' && Number.isFinite(parsed))
          attempt.retryAfter = Math.min(this.clock() + MAX_DEFER_MS, parsed);
      }
      await response.body?.cancel();
    } catch (error) {
      attempt.error = error;
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    return attempt;
  }
  /** Whether another attempt could never succeed. @param {Attempt} attempt */
  refused({ status, error }) {
    return (
      this.transport.terminal(error) ||
      (status !== null && ![408, 429].includes(status) && status < 500)
    );
  }
  /**
   * Records an attempt on the row that still holds its lease: accepted mail moves
   * accepted_seq (and queues newer mail after the cooldown); anything else retries
   * with backoff until the attempt limit or a final refusal, which fail() then settles. An attempt
   * this server's own stop interrupted does not count; its batch and event stay fixed.
   * @param {QueueRow} current @param {Claim} claim @param {Attempt} attempt
   */
  settle(current, { lease, batchSeq }, attempt) {
    const { table, key, clears, time, accepted, delay } = this.transport,
      finished = this.clock(),
      status = attempt.status;
    if (accepted(status)) {
      this.writeDeadline(
        `UPDATE ${table} SET previous_accepted_seq=accepted_seq,accepted_seq=MAX(accepted_seq,?),state=CASE WHEN target_seq>? THEN 'queued' ELSE 'accepted' END,
        ${clears},attempts=0,lease_id=NULL,lease_until=NULL,next_attempt_at=CASE WHEN target_seq>? THEN MAX(?,cooldown_until) ELSE NULL END,
        last_accepted_at=?,last_http_status=?,updated_at=? WHERE ${key}=? AND lease_id=?`,
        batchSeq,
        batchSeq,
        batchSeq,
        finished,
        time(finished),
        status,
        time(finished),
        current[key],
        lease,
      );
      return;
    }
    if (this.stopped && status === null) {
      this.write(
        `UPDATE ${table} SET state='retrying',attempts=MAX(1,attempts-1),lease_id=NULL,lease_until=NULL,
        next_attempt_at=MAX(?,cooldown_until),updated_at=? WHERE ${key}=? AND lease_id=?`,
        finished,
        time(finished),
        current[key],
        lease,
      );
      return;
    }
    if (this.refused(attempt) || current.attempts >= MAX_ATTEMPTS) {
      failLeasedBatch(this, current, { claim: { lease, batchSeq }, attempt, stamp: finished });
      return;
    }
    this.writeDeadline(
      `UPDATE ${table} SET state='retrying',lease_id=NULL,lease_until=NULL,next_attempt_at=?,retry_after=?,
        last_http_status=?,updated_at=? WHERE ${key}=? AND lease_id=?`,
      Math.max(finished + delay(current.attempts), current.cooldown_until, attempt.retryAfter),
      attempt.retryAfter,
      status,
      time(finished),
      current[key],
      lease,
    );
    // An ACK can arrive during the POST, when its lease prevented an early release.
    this.onSettlement(current.principal_id);
  }
}

// @ts-check
// Native MCP inbox.ready event subscriptions: signed webhook delivery on the shared outbox
// engine, with callback verification, renewal and secret rotation.
// Callback URLs go through outbox.mjs and webhook-fetch.mjs; never fetch them directly.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  McpEventDelivery,
  iso,
  MAX_DELIVERIES,
  MAX_SUBSCRIPTIONS,
  COOLDOWN,
} from './mcp-event-delivery.mjs';
import {
  McpEventError,
  denied,
  parameters,
  listEvents,
  checkEcho,
  verificationFailure,
  EVENT,
} from './mcp-event-protocol.mjs';
export { McpEventError } from './mcp-event-protocol.mjs';
import { tx } from './sqlite.mjs';
import { activeStates } from './outbox.mjs';
/**
 * @typedef {import('./outbox.mjs').QueueRow} QueueRow
 * @typedef {import('./outbox.mjs').WakeAgent} WakeAgent
 * @typedef {import('./mcp-event-delivery.mjs').Binding} Binding
 * @typedef {import('./mcp-event-protocol.mjs').Target} Target
 * @typedef {{principalId:string, tokenId:string, origin:string, expected?:string|null, requestKey?:string|null}} EventContext
 * @typedef {ReturnType<typeof renewal>} Renewal
 * @typedef {Renewal & { binding: Binding, id: string, prior: QueueRow | undefined, target: Target, cached: boolean }} Subscription
 */
const VERIFY_WINDOW = 60000,
  VERIFY_LIMIT = 20,
  VERIFY_CACHE = 300000,
  ROTATION = 300000;
/** @param {string} value */
const hash = (value) => createHash('sha256').update(value).digest('hex');

// Rotate the revision and allow the old key briefly on a secret change.
// Renewing the same key keeps any existing rotation window.
/** @param {QueueRow | undefined} prior @param {Target} target @param {number} savedAt */
function renewal(prior, target, savedAt) {
  const rotated = !!prior && prior.secret !== target.secret;
  const revived = !prior || prior.expires_at <= savedAt;
  return {
    savedAt,
    expires: savedAt + target.ttl,
    rotated,
    revived,
    revision: rotated || revived ? randomUUID() : prior.revision,
    ...(rotated
      ? { previous: prior.secret, previousUntil: savedAt + ROTATION }
      : {
          previous: prior?.previous_secret ?? null,
          previousUntil: prior?.previous_secret_until ?? null,
        }),
  };
}

export class McpEventsService extends McpEventDelivery {
  /** @param {import('node:sqlite').DatabaseSync} database @param {import('./outbox.mjs').Options} [options] */
  constructor(database, options = {}) {
    super(database, options);
    /** @type {Map<string, Promise<unknown>>} */
    this.serial = new Map();
  }
  async close() {
    await Promise.allSettled([super.close(), ...this.serial.values()]);
  }
  /**
   * @template T
   * @param {string} principal @param {() => T | Promise<T>} work
   * @returns {Promise<T>}
   */
  exclusive(principal, work) {
    if (this.stopped) return Promise.reject(new Error('MCP events service is closing.'));
    // Preserve each agent's mutation order without letting its callback verification
    // delay settings changes or subscription management for unrelated agents.
    const pending = (this.serial.get(principal) ?? Promise.resolve()).then(() => {
      if (this.stopped) throw new Error('MCP events service is closing.');
      return work();
    });
    const settled = pending
      .catch(() => {})
      .finally(() => {
        if (this.serial.get(principal) === settled) this.serial.delete(principal);
      });
    this.serial.set(principal, settled);
    return pending;
  }
  /**
   * The caller's valid access key, bound to its OAuth grant when it has one.
   * @param {EventContext} context @returns {Binding}
   */
  binding(context) {
    if (
      !context ||
      typeof context.principalId !== 'string' ||
      typeof context.tokenId !== 'string' ||
      typeof context.origin !== 'string'
    )
      denied();
    const token = {
      principal_id: context.principalId,
      binding_kind: 'token',
      binding_id: context.tokenId,
      origin: context.origin,
    };
    if (!this.authorized(token)) denied();
    const linked = /** @type {{ grant_id: string } | undefined} */ (
      this.db
        .prepare('SELECT grant_id FROM mcp_oauth_access WHERE token_id=?')
        .get(token.binding_id)
    );
    if (!linked) return token;
    const binding = { ...token, binding_kind: 'grant', binding_id: linked.grant_id };
    if (!this.authorized(binding)) denied();
    return binding;
  }
  /** @param {EventContext} context @param {unknown} [params] */
  async list(context, params = {}) {
    this.binding(context);
    return listEvents(params);
  }
  /**
   * The binding's subscription to `url`: its stable id and current row, refused when another binding owns it.
   * @param {Binding} binding @param {string} url
   */
  owned(binding, url) {
    const id = 'sub_' + hash(JSON.stringify([binding.principal_id, url, EVENT, {}]));
    const prior = /** @type {QueueRow | undefined} */ (
      this.db.prepare('SELECT * FROM mcp_event_subscriptions WHERE id=?').get(id)
    );
    if (
      prior &&
      (prior.binding_kind !== binding.binding_kind ||
        prior.binding_id !== binding.binding_id ||
        prior.origin !== binding.origin)
    )
      denied();
    return { id, prior };
  }
  /** @param {Binding} binding @param {string} id @param {Target} target */
  async verify(binding, id, target) {
    this.reserveVerification(binding.principal_id);
    const challenge = randomBytes(32).toString('base64url'),
      body = JSON.stringify({ type: 'verification', challenge });
    let response;
    try {
      response = await this.requestVerification(
        { ...target, id },
        body,
        'verification_' + randomUUID(),
      );
      await checkEcho(response, challenge);
    } catch (error) {
      throw verificationFailure(error);
    } finally {
      await response?.body?.cancel().catch(() => {});
    }
  }
  /**
   * Counts a verification against the agent's per-minute limit, or refuses it.
   * @param {string} principal
   */
  reserveVerification(principal) {
    const stamp = this.clock();
    this.db
      .prepare('INSERT OR IGNORE INTO mcp_event_limits(principal_id) VALUES(?)')
      .run(principal);
    const allowed = this.db
      .prepare(`UPDATE mcp_event_limits SET verification_window_start=CASE WHEN verification_window_start<=? THEN ? ELSE verification_window_start END,
      verification_attempts=CASE WHEN verification_window_start<=? THEN 1 ELSE verification_attempts+1 END
      WHERE principal_id=? AND (verification_window_start<=? OR verification_attempts<?) RETURNING principal_id`)
      .get(
        stamp - VERIFY_WINDOW,
        stamp,
        stamp - VERIFY_WINDOW,
        principal,
        stamp - VERIFY_WINDOW,
        VERIFY_LIMIT,
      );
    if (!allowed)
      throw new McpEventError(
        -32015,
        'rate_limited',
        'Callback verification is temporarily rate limited.',
      );
  }
  /**
   * @param {EventContext} context
   * @param {'subscribe'|'unsubscribe'} action
   * @param {{target: unknown,prior:QueueRow|undefined,preflight?:boolean}} change
   */
  checkChange(context, action, { target, prior, preflight }) {
    const { requestKey, expected, principalId } = context;
    if (expected != null && expected !== (prior?.revision ?? '0'))
      throw new McpEventError(-32000, 'version_conflict', 'Subscription changed.');
    if (requestKey == null) return;
    if (!requestKey.trim() || requestKey.length > 160)
      throw new McpEventError(-32602, 'invalid_key', 'Invalid operation key.');
    const key = [principalId, 'events/' + action, hash(requestKey)];
    const applied = preflight
      ? this.db
          .prepare('SELECT 1 FROM write_receipts WHERE actor=? AND operation=? AND request_key=?')
          .get(...key)
      : !this.db
          .prepare(
            'INSERT OR IGNORE INTO write_receipts(actor,operation,request_key,request_hash) VALUES(?,?,?,?)',
          )
          .run(...key, hash(JSON.stringify(target))).changes;
    if (applied)
      throw new McpEventError(-32000, 'operation_applied', 'This operation key was already used.');
  }
  /** @param {EventContext} context @param {unknown} params */
  async subscribe(context, params) {
    const target = parameters(params, true);
    return this.exclusive(context?.principalId, () => this.subscribeNow(context, target));
  }
  /** @param {EventContext} context @param {Target} target */
  async subscribeNow(context, target) {
    const binding = this.binding(context),
      stamp = this.clock();
    const active = this.evictEnded(binding.principal_id, stamp);
    const { id, prior } = this.owned(binding, target.url);
    if (!prior && active >= MAX_SUBSCRIPTIONS)
      throw new McpEventError(
        -32000,
        'subscription_limit',
        'This agent already has the maximum number of subscriptions.',
      );
    const cached =
      !!prior && prior.secret === target.secret && prior.verified_at + VERIFY_CACHE > stamp;
    if (!cached) {
      // Reject stale callbacks before contacting them. Only commit the receipt
      // with the subscription so a failed verification can still be retried.
      this.checkChange(context, 'subscribe', { target, prior, preflight: true });
      await this.verify(binding, id, target);
    }
    this.binding(context);
    const plan = renewal(prior, target, this.clock());
    const subscription = { binding, id, prior, target, cached, ...plan };
    const deadline = tx(this.db, () => {
      this.checkChange(context, 'subscribe', subscription);
      this.checkUnchanged(id, prior);
      this.saveSubscription(subscription);
      this.db
        .prepare('INSERT OR IGNORE INTO mcp_event_limits(principal_id) VALUES(?)')
        .run(binding.principal_id);
      return this.queueSubscription(subscription);
    });
    // Abort only after the new revision committed. An ordinary renewal keeps its lease.
    this.cancelDelivery(id, plan.revision);
    // A mail hint can fire before verification finishes and find no subscription.
    if (this.timer && typeof deadline === 'number') this.schedule(deadline);
    return {
      ...(context.requestKey || context.expected
        ? { _meta: { 'openrelay/revision': plan.revision } }
        : {}),
      id,
      refreshBefore: iso(plan.expires),
      cursor: null,
      truncated: false,
    };
  }
  // Verification awaited the callback; another change to this subscription wins.
  /** @param {string} id @param {QueueRow | undefined} prior */
  checkUnchanged(id, prior) {
    const current = /** @type {{ revision: string } | undefined} */ (
      this.db.prepare('SELECT revision FROM mcp_event_subscriptions WHERE id=?').get(id)
    );
    if ((current?.revision ?? null) !== (prior?.revision ?? null))
      throw new McpEventError(
        -32000,
        'subscription_changed',
        'The subscription changed. Try again.',
      );
  }
  /** @param {Subscription} subscription */
  saveSubscription({
    binding,
    id,
    prior,
    target,
    cached,
    savedAt,
    expires,
    revision,
    previous,
    previousUntil,
  }) {
    this.db
      .prepare(`INSERT INTO mcp_event_subscriptions(id,principal_id,binding_kind,binding_id,origin,name,arguments,url,secret,previous_secret,previous_secret_until,verified_at,expires_at,revision,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'{}',?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,previous_secret=excluded.previous_secret,previous_secret_until=excluded.previous_secret_until,
            verified_at=excluded.verified_at,expires_at=excluded.expires_at,revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(
        id,
        binding.principal_id,
        binding.binding_kind,
        binding.binding_id,
        binding.origin,
        EVENT,
        target.url,
        target.secret,
        previous,
        previousUntil,
        cached ? prior?.verified_at : savedAt,
        expires,
        revision,
        prior?.created_at ?? savedAt,
        savedAt,
      );
  }
  /**
   * Queues current mail for a new or revived subscription, or one whose new secret may fix failed
   * deliveries. A renewal keeps its queue.
   * @param {Subscription} subscription
   */
  queueSubscription({ binding, id, savedAt, rotated, revived }) {
    const restart =
      revived ||
      (rotated &&
        !!this.db
          .prepare("SELECT 1 FROM mcp_event_queue WHERE subscription_id=? AND state='failed'")
          .get(id));
    return this.db
      .prepare(`INSERT INTO mcp_event_queue(subscription_id,target_seq,state,next_attempt_at,updated_at)
          SELECT :id,COALESCE(MAX(message_seq),0),CASE WHEN MAX(message_seq) IS NOT NULL THEN 'queued' ELSE 'idle' END,
            CASE WHEN MAX(message_seq) IS NOT NULL THEN :savedAt END,:savedAt
          FROM deliveries WHERE recipient_id=:principal AND acked_at IS NULL AND wake_requested=1
          ON CONFLICT(subscription_id) DO UPDATE SET
            target_seq=MAX(target_seq,excluded.target_seq),
            accepted_seq=CASE WHEN :restart THEN 0 ELSE accepted_seq END,
            state=CASE WHEN :restart THEN excluded.state WHEN :rotated AND state='sending' THEN 'queued' ELSE state END,
            next_attempt_at=CASE WHEN :restart THEN MAX(excluded.next_attempt_at,cooldown_until) WHEN :rotated AND state='sending' THEN MAX(:savedAt,cooldown_until) ELSE next_attempt_at END,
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
        principal: binding.principal_id,
        restart: Number(restart),
        rotated: Number(rotated),
        releaseLease: Number(rotated || revived),
      })?.next_attempt_at;
  }
  /** @param {EventContext} context @param {unknown} params */
  async unsubscribe(context, params) {
    const target = parameters(params, false);
    return this.exclusive(context?.principalId, async () => {
      const binding = this.binding(context),
        { id, prior } = this.owned(binding, target.url);
      tx(this.db, () => {
        this.checkChange(context, 'unsubscribe', { target, prior });
        this.db
          .prepare(
            'DELETE FROM mcp_event_subscriptions WHERE id=? AND principal_id=? AND binding_kind=? AND binding_id=?',
          )
          .run(id, binding.principal_id, binding.binding_kind, binding.binding_id);
      });
      this.cancelDelivery(id);
      return {};
    });
  }
  /** @param {string} principal */
  async status(principal) {
    return this.statusPage([this.statusAgent(principal, Number.MAX_SAFE_INTEGER)]).get(principal);
  }
  /** @param {WakeAgent[]} agents */
  statusPage(agents) {
    const results = /** @type {QueueRow[]} */ (
      this.db
        .prepare(`SELECT s.id,s.principal_id,s.binding_kind,s.binding_id,s.origin,s.expires_at,
          q.state,q.last_attempt_at,q.last_accepted_at,q.last_http_status,q.next_attempt_at,q.attempts
          FROM mcp_event_subscriptions s LEFT JOIN mcp_event_queue q ON q.subscription_id=s.id
          WHERE s.principal_id IN (SELECT value FROM json_each(?)) ORDER BY s.created_at,s.id`)
        .all(JSON.stringify(agents.map((a) => a.id)))
    );
    const byId = Map.groupBy(results, (row) => row.principal_id);
    return new Map(
      agents.map((agent) => [agent.id, this.describe(agent, byId.get(agent.id) ?? [])]),
    );
  }
  /** @param {WakeAgent} agent @param {QueueRow[]} results */
  describe(agent, results) {
    const { pending } = agent,
      stamp = this.clock();
    const subscriptions = results.map((row) => this.subscriptionStatus(row, agent, stamp));
    const active = subscriptions.filter((s) => s.active);
    return {
      supported: true,
      configured: active.length > 0,
      active_subscriptions: active.length,
      subscriptions,
      automatic_wake: active.some((s) => s.state !== 'failed'),
      pending_count: pending,
      cooldown_seconds: COOLDOWN / 1000,
      max_attempts_per_hour: MAX_DELIVERIES,
      accepted_means:
        'The app accepted the inbox signal. Messages remain pending until the agent acknowledges handling them.',
    };
  }
  /** @param {string} principal @param {string | null} [id] @param {()=>void} [approve] */
  async disconnect(principal, id, approve) {
    return this.exclusive(principal, async () => {
      const removed = tx(this.db, () => {
        approve?.();
        return this.db
          .prepare(
            'DELETE FROM mcp_event_subscriptions WHERE principal_id=? AND (? IS NULL OR id=?) RETURNING id',
          )
          .all(principal, id || null, id || null);
      });
      for (const row of removed) this.cancelDelivery(String(row.id));
      return this.status(principal);
    });
  }
  /**
   * Requeues the current inbox for chosen subscriptions that are valid and resting.
   * @param {string} principal @param {string | null} [id] @param {()=>void} [approve]
   */
  async retry(principal, id, approve) {
    return this.exclusive(principal, async () => {
      let deadline = Infinity;
      tx(this.db, () => {
        approve?.();
        const results = /** @type {QueueRow[]} */ (
          this.db
            .prepare(
              'SELECT * FROM mcp_event_subscriptions WHERE principal_id=? AND (? IS NULL OR id=?)',
            )
            .all(principal, id || null, id || null)
        );
        const stamp = this.clock(),
          targetSeq = this.pendingWake(principal, 'latest', Number.MAX_SAFE_INTEGER);
        for (const row of results) {
          if (this.ended(row, stamp)) continue;
          const updated = this.db
            .prepare(`UPDATE mcp_event_queue SET target_seq=?,accepted_seq=0,batch_seq=NULL,event_id=NULL,event_body=NULL,
          state=?,attempts=0,next_attempt_at=CASE WHEN ? THEN MAX(?,cooldown_until) ELSE NULL END,
          lease_id=NULL,lease_until=NULL,last_accepted_at=NULL,last_http_status=NULL,updated_at=?
          WHERE subscription_id=? AND state NOT IN (${activeStates.map(() => '?').join(',')}) AND (lease_id IS NULL OR lease_until<=?)
          RETURNING next_attempt_at`)
            .get(
              targetSeq ?? 0,
              targetSeq !== null ? 'queued' : 'idle',
              Number(targetSeq !== null),
              stamp,
              stamp,
              row.id,
              ...activeStates,
              stamp,
            );
          if (typeof updated?.next_attempt_at === 'number')
            deadline = Math.min(deadline, updated.next_attempt_at);
        }
      });
      if (this.timer && Number.isFinite(deadline)) this.schedule(deadline);
      return this.status(principal);
    });
  }
}

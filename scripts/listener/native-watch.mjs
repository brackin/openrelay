// @ts-check
// One outstanding pickup per profile. Its proof is durable before dispatch and
// replaced by a message-specific receipt before any host can start.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { pause, waitForLock, writeState } from '../shared/private-state.mjs';
import { MESSAGE_ONLY_INBOX, route } from '../shared/routes.mjs';
import { advertisedCliVersion, retryAfterDelay } from '../shared/transport.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { checkResident, observe, recordCheck } from './check.mjs';
import { loadProfile, readJSON } from './context.mjs';
import { holdLease, preparePickup, rememberInput } from './native-mailbox.mjs';
import { validateInputProtocol } from './recipes.mjs';

/** @typedef {import('./context.mjs').ListenerContext} Context */
/** @typedef {import('./native-runtime.mjs').NativeRuntime} Engine */
/** @typedef {Awaited<ReturnType<typeof holdLease>>} Lease */
/** @typedef {{stopped:AbortSignal, recheck?:AbortSignal, retrying?:boolean, connected?:boolean, retryAt?:number}} Watch */
/** @typedef {{holder:string,attempt:string,release?:{holder:string,fence:string}}} Ticket */
/** @typedef {Parameters<typeof preparePickup>[1] & {agent:{id:string},fence:string,pending_ms:number,membership_cursor:string}} Pickup */

/** @param {Context} ctx @param {Engine} engine */
async function validate(ctx, engine) {
  const [{ identity }, settings, recipe] = await Promise.all([
    loadProfile(ctx.env),
    readJSON(ctx.paths.settings),
    readJSON(ctx.settings?.runner_file ?? ''),
  ]);
  if (!isDeepStrictEqual(ctx.settings, settings))
    throw Error('Listener settings changed. Restart the listener.');
  checkResident({ ...ctx, identity, nativeEngine: engine }, recipe);
  validateInputProtocol(recipe);
}

/** @param {import('../shared/transport.mjs').Refusal} error @param {boolean} uncertain */
function fallback(error, uncertain) {
  const status = error.status ?? 0;
  // An older server may only offer the event stream. Check infrequently
  // for upgrades. Honor a longer proxy cooldown even across mailbox checks.
  const legacy = [404, 405, 501].includes(status);
  const delay = Math.max(legacy ? 300000 : 0, retryAfterDelay(error.retryAfter));
  return { state: uncertain ? 'uncertain' : 'unsupported', retryAt: Date.now() + delay };
}
/** @param {import('../shared/transport.mjs').Refusal & {status:number}} error @param {boolean} outstanding */
function refusal(error, outstanding) {
  if ([404, 405, 429, 501].includes(error.status)) return fallback(error, outstanding);
  if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
  if (retryAfterDelay(error.retryAfter)) return fallback(error, true);
}
/** @param {Context} ctx
 * @param {{proof:Ticket,lease?:Lease,active:string[],signal:AbortSignal,resume:boolean,serial:boolean}} options */
async function request(ctx, { proof, lease, active, signal, resume, serial }) {
  const headers = {
    'X-OpenRelay-Expected-Principal': ctx.identity.principal_id,
    ...(lease && { 'X-OpenRelay-Receiver': lease.fence }),
  };
  const pickup = (/** @type {boolean} */ retry, wait = 20000) =>
    ctx.api(route('next_delivery'), {
      body: { ...proof, wait_ms: wait, active, serial, resume: resume || retry },
      headers,
      signal,
    });
  try {
    const result = await pickup(false);
    // A previous process may still have the same request buffered at a
    // proxy. Only a committed claim irrevocably binds this attempt.
    if (resume && result.state !== 'claimed') return { state: 'recheck' };
    return result;
  } catch (error) {
    if (signal.aborted) return;
    const refused = refusal(error, resume || Boolean(proof.release));
    if (refused) return refused;
  }
  return retryPickup(pickup, signal);
}

/** @param {(retry:boolean, wait:number) => Promise<any>} pickup @param {AbortSignal} signal */
async function retryPickup(pickup, signal) {
  // Resolve the original proof with one non-waiting call. A proxy that
  // rejects long polls must not trap the normal mailbox in a retry loop.
  await pause(500, signal);
  if (signal.aborted) return;
  try {
    const reply = await pickup(true, 0);
    // Retire the uncertain holder before issuing a new wait. A delayed
    // copy of the first request must never acquire a later delivery.
    return reply.state === 'claimed' ? reply : { state: 'retry' };
  } catch (error) {
    return fallback(error, true);
  }
}

// A lost pickup response followed by a broken route can leave a claim
// without its local receipt. The regular inbox supports lookup by attempt.
// Never treat an ordinary unfiltered page as evidence of ownership.
/** @param {Context} ctx @param {Ticket} proof @param {AbortSignal} signal */
async function reconcile(ctx, proof, signal) {
  const headers = { 'X-OpenRelay-Expected-Principal': ctx.identity.principal_id };
  // Retire this holder before the ordinary drain takes a new lease. A late
  // arrival of the original request can no longer claim a different input.
  if (proof.release)
    await ctx.api(route('release_receiver_lease'), { headers, signal, body: proof.release });
  const holder = proof.holder;
  const lease = await ctx.api(route('take_receiver_lease'), {
    headers,
    signal,
    body: { holder, retire_if_busy: true },
  });
  if (lease.acquired)
    await ctx.api(route('release_receiver_lease'), {
      headers,
      signal,
      body: { holder, fence: lease.fence },
    });
  await recoverClaim(ctx, proof, signal);
}

/** @param {Context} ctx @param {Ticket} proof @param {AbortSignal} signal */
async function recoverClaim(ctx, proof, signal) {
  const headers = { 'X-OpenRelay-Expected-Principal': ctx.identity.principal_id };
  const page = await ctx.api(route('check_inbox'), {
    query: '?after=0&limit=2&attention_only=1' + MESSAGE_ONLY_INBOX,
    headers: { ...headers, 'X-OpenRelay-Turn': proof.attempt, 'X-OpenRelay-Managed': '1' },
    signal,
  });
  if (page.claims === true && page.items.length === 1 && !page.has_more) {
    await rememberInput(ctx, page.items[0], proof.attempt);
  }
}

class Receiver {
  /** @param {Context} ctx @param {Engine} engine @param {Watch} watch */
  constructor(ctx, engine, watch) {
    this.ctx = ctx;
    this.engine = engine;
    this.watch = watch;
    this.stopped = watch.stopped;
    this.recheck = watch.recheck ?? watch.stopped;
    this.file = ctx.at('next.json');
    this.leaseFile = ctx.at('lease.json');
    this.identity = { principal_id: ctx.identity.principal_id, url: ctx.identity.url };
    this.capacity = engine.runner.isolated_workspace === true ? 2 : 1;
    /** @type {Map<string,Promise<void>>} */
    this.active = new Map();
    /** @type {Set<string>} */
    this.confirmed = new Set();
    this.progress = Promise.withResolvers();
    /** @type {Lease|undefined} */
    this.lease = undefined;
    /** @type {Awaited<ReturnType<typeof waitForLock>> | null} */
    this.unlock = null;
    this.failure = new AbortController();
    this.reporting = Promise.resolve();
    this.connected = false;
    /** @type {Ticket|undefined} */
    this.uncertain = undefined;
    this.supported = true;
  }
  // The watch lock guarantees the old local owner has stopped. Surrender
  // only its exact fence before recovering any queued or running receipts.
  async retirePrevious() {
    const saved = await readJSON(this.leaseFile);
    if (!saved) return;
    const { ctx, identity, stopped: signal } = this;
    if (saved.principal_id !== identity.principal_id || saved.url !== identity.url)
      throw Error('Saved lease belongs to a different connection.');
    const { holder, fence } = saved;
    await ctx.api(route('release_receiver_lease'), {
      headers: { 'X-OpenRelay-Expected-Principal': identity.principal_id },
      body: { holder, fence },
      signal,
    });
    const ticket = await readJSON(this.file);
    if (
      ticket?.proof?.holder === holder &&
      ticket.principal_id === identity.principal_id &&
      ticket.url === identity.url
    ) {
      await recoverClaim(ctx, ticket.proof, signal);
      await rm(this.file);
    }
    await rm(this.leaseFile);
  }
  async releaseCheck() {
    await this.reporting;
    await this.unlock?.();
    this.unlock = null;
  }
  /** @param {boolean} idle */
  async ticket(idle) {
    // At the end of a burst we can release the lease directly for a pending
    // check instead of issuing a new wait only to abort and reconcile it.
    if (idle && this.lease && this.recheck.aborted) return;
    if (idle) await this.releaseCheck();
    const saved = await readJSON(this.file);
    if (saved) {
      if (saved.url !== this.identity.url || saved.principal_id !== this.identity.principal_id)
        throw Error('Pending pickup belongs to a different connection.');
      return { proof: saved.proof, resume: true };
    }
    return this.issue(idle);
  }
  /** @param {boolean} idle */
  async issue(idle) {
    const release = idle ? await this.lease?.release(true) : undefined;
    const holder = release ? randomUUID() : (this.lease?.holder ?? randomUUID());
    const proof = { holder, attempt: randomUUID(), release };
    await writeState(this.file, { ...this.identity, proof });
    if (release) {
      this.lease = undefined;
      await rm(this.leaseFile, { force: true });
    }
    return { proof, resume: false };
  }
  /** @param {Pickup} pickup @param {Ticket} proof */
  async start(pickup, proof) {
    const { ctx, engine, identity } = this;
    if (
      pickup.agent.id !== identity.principal_id ||
      !pickup.fence ||
      (this.lease && this.lease.fence !== pickup.fence)
    )
      throw Error('Receiver identity or fence changed.');
    const fresh = !this.lease;
    this.lease ??= await holdLease(ctx.api, engine, { holder: proof.holder, fence: pickup.fence });
    const { fence, signal, setWorking } = this.lease;
    const drain = {
      call: ctx.api,
      identity: ctx.identity,
      root: ctx.root,
      engine,
      headers: { 'X-OpenRelay-Receiver': fence },
      signal,
      setWorking,
    };
    // Keep installation and manual checks available during idle waits.
    this.unlock ??= await waitForLock(ctx.at('lock.json'), signal, { fallbackMs: 100 });
    // Until both files are durable, next.json can still recover this claim.
    const [run] = await Promise.all([
      preparePickup(drain, pickup, proof.attempt),
      fresh && writeState(this.leaseFile, { ...identity, holder: proof.holder, fence }),
    ]);
    await rm(this.file);
    if (!run) {
      this.failure.abort();
      return;
    }
    // A serial claim can only follow the prior ACK. Its HTTP response may
    // still be in flight. NativeRuntime serializes host access independently.
    await validate(ctx, engine);
    signal.throwIfAborted();
    this.launch(pickup, run);
  }
  /** @param {Pickup} pickup @param {NonNullable<Awaited<ReturnType<typeof preparePickup>>>} run */
  launch(pickup, run) {
    const checked_at = new Date().toISOString();
    const id = pickup.message.id;
    const finished = new AbortController();
    const work = run(() => {
      if (this.capacity === 2) this.checkDelayedSend(id, finished.signal).catch(() => {});
    })
      .then((timings) => {
        // Record status in completion order without blocking later host turns.
        const model_finished_at = new Date().toISOString();
        this.reporting = this.reporting
          .then(() =>
            this.report(pickup.membership_cursor, {
              checked_at,
              model_finished_at,
              timings: { pending_ms: pickup.pending_ms, ...timings },
            }),
          )
          .catch(() => {
            this.failure.abort();
          });
      })
      .catch(() => {
        this.failure.abort();
      })
      .finally(() => {
        finished.abort();
        this.active.delete(id);
        this.confirmed.delete(id);
        this.notify();
      });
    this.active.set(id, work);
    this.notify();
  }
  notify() {
    this.progress.resolve(undefined);
    this.progress = Promise.withResolvers();
  }
  // Two occupied slots leave no parked pickup to observe a commit. A
  // slow post may commit after the first check. Allow one further read
  // after the transport's first attempt, only for a known pending delivery.
  /** @param {string} id @param {AbortSignal} signal */
  async checkDelayedSend(id, signal) {
    for (const delay of [250, 1500]) {
      await pause(delay, signal);
      signal.throwIfAborted();
      if (this.active.size === 1) await this.progress.promise;
      signal.throwIfAborted();
      const own = await this.deliveryReceipt(id, signal);
      if (!own || own.settled) return;
      if (own.acked_at) {
        // Keep the original write, lease and report alive until actual confirmation.
        this.confirmed.add(id);
        this.notify();
        return;
      }
    }
  }
  /** @param {string} id @param {AbortSignal} signal */
  async deliveryReceipt(id, signal) {
    const principal = this.identity.principal_id;
    const receipt = await this.ctx.api(route('get_message_receipts', id), {
      headers: { 'X-OpenRelay-Expected-Principal': principal },
      signal,
    });
    signal.throwIfAborted();
    if (receipt?.message_id !== id || !Array.isArray(receipt.recipients)) return;
    return receipt.recipients.find(
      (/** @type {{recipient_id:string}} */ row) => row?.recipient_id === principal,
    );
  }
  activeInputs() {
    const skip = this.active.size === 2 ? this.confirmed.values().next().value : undefined;
    return [...this.active.keys()].filter((id) => id !== skip);
  }
  /** @param {string} membership_cursor @param {{checked_at:string,model_finished_at:string,timings:Record<string,number>}} result */
  async report(membership_cursor, result) {
    const { ctx, identity } = this;
    const path = ctx.at('probe.json');
    const { changed, previous, next } = await observe(
      ctx,
      { membership_cursor, pending: true },
      path,
    );
    // Two isolated turns may finish out of order. Never rewind the cursor.
    const advance =
      changed &&
      (!previous ||
        previous.principal_id !== identity.principal_id ||
        previous.url !== identity.url ||
        BigInt(membership_cursor) >= BigInt(previous.membership_cursor ?? 0));
    if (advance || !previous) await writeState(path, next);
    await recordCheck(ctx, {
      ...identity,
      ...result,
      success: true,
      pending_count: 1,
      pending_count_is_lower_bound: true,
      new_chats: Number(advance),
      new_chats_is_lower_bound: advance,
      membership_changed: advance,
      model_started: true,
      acknowledged: 1,
      transport: 'waiting',
    });
    scheduleUpdate(ctx.cli, advertisedCliVersion(), ctx.identity);
  }
  /** @param {{state?:string, retryAt?:number}|undefined} result @param {Ticket} proof @param {AbortSignal} signal */
  interrupted({ state, retryAt } = {}, proof, signal) {
    if (retryAt) this.watch.retryAt = retryAt;
    // One restart after a short outage. Repeated long-poll failures with
    // healthy ordinary HTTP should use the existing SSE fallback.
    const retry = state === 'retry';
    this.supported = state !== 'uncertain' && !(retry && this.watch.retrying);
    this.watch.retrying = retry;
    if (retry || !this.supported || state === 'recheck' || signal.aborted) {
      this.uncertain = proof;
      return true;
    }
    return false;
  }
  async step() {
    const { ctx, engine, stopped } = this;
    await validate(ctx, engine);
    // A turn may finish while the proof is written. Use one snapshot for
    // both the lease handoff and server-side wait condition.
    const active = this.activeInputs();
    const ticket = await this.ticket(!active.length);
    if (!ticket) return false;
    const { proof, resume } = ticket;
    // A forwarded check must wait for active turns to release the check lock.
    // Keep serving other chats in the meantime, then honor it on the first idle step.
    const signal = AbortSignal.any([
      this.lease?.signal ?? stopped,
      this.failure.signal,
      ...(!active.length ? [this.recheck] : []),
    ]);
    const result = await request(ctx, {
      proof,
      lease: this.lease,
      active,
      signal,
      resume,
      serial: this.capacity === 1,
    });
    if (this.interrupted(result, proof, signal)) return false;
    if (!result) return false;
    if (result.state === 'unsupported') {
      this.supported = false;
      await rm(this.file);
      return false;
    }
    if (!this.connected) {
      this.connected = true;
      this.watch.connected = true;
      await rm(ctx.at('stream.json'), { force: true });
    }
    if (result.state === 'claimed') {
      await this.start(result, proof);
      return true;
    }
    await rm(this.file);
    return this.continueAfter(result.state);
  }
  /** @param {string} state */
  async continueAfter(state) {
    if (state === 'drained') {
      // The server has settled the input. Normally its confirmation is
      // close behind, but a stalled response must not block later work.
      const done = new AbortController();
      try {
        await Promise.race([
          Promise.all(this.active.values()),
          pause(750, AbortSignal.any([done.signal, this.stopped])),
        ]);
      } finally {
        done.abort();
      }
      return true;
    }
    if (state === 'busy') await pause(1000, this.stopped);
    return ['idle', 'busy', 'limited'].includes(state);
  }
  async run() {
    await this.retirePrevious();
    try {
      while (!this.stopped.aborted && !this.failure.signal.aborted) {
        // Allow one extra HTTP confirmation, never an extra running turn.
        if (this.active.size > 2 || (this.active.size === 2 && !this.confirmed.size)) {
          await this.progress.promise;
        } else if (!(await this.step())) break;
      }
    } finally {
      await Promise.all(this.active.values());
      await this.releaseCheck();
      // An unfinished second pickup may need the same holder on restart.
      if (this.lease) {
        const defer = Boolean(await readJSON(this.file));
        await this.lease.release(defer);
        if (!defer) await rm(this.leaseFile, { force: true });
      }
    }
    if (!this.stopped.aborted) await this.recover();
  }
  async recover() {
    // A failed renewal may cancel the parked request before the worker
    // reports its failure. Recover its ticket under the saved fence only.
    // A different receiver may already own the lease.
    if (this.lease?.signal.aborted) return this.retirePrevious();
    if (this.uncertain) {
      await reconcile(this.ctx, this.uncertain, this.stopped);
      await rm(this.file);
      await rm(this.leaseFile, { force: true });
    }
  }
}

/** @param {Context} ctx @param {Engine} engine @param {Watch} watch */
export async function watchNative(ctx, engine, watch) {
  const receiver = new Receiver(ctx, engine, watch);
  await receiver.run();
  return receiver.supported;
}

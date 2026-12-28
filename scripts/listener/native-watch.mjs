// @ts-check
// One outstanding pickup per profile. Its proof is durable before dispatch and
// replaced by a message-specific receipt before any host can start.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { pause, takeLock, writeState } from '../shared/private-state.mjs';
import { MESSAGE_ONLY_INBOX, route } from '../shared/routes.mjs';
import { advertisedCliVersion } from '../shared/transport.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { checkResident, observe, recordCheck } from './check.mjs';
import { loadProfile, readJSON } from './context.mjs';
import { holdLease, preparePickup, rememberInput } from './native-mailbox.mjs';
import { validateInputProtocol } from './recipes.mjs';

/** @typedef {import('./context.mjs').ListenerContext} Context */
/** @typedef {import('./native-runtime.mjs').NativeRuntime} Engine */
/** @typedef {Awaited<ReturnType<typeof holdLease>>} Lease */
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

/** @param {number} status */
const permanent = (status) => status >= 400 && status < 500 && status !== 429;
/** @param {Context} ctx
 * @param {{proof:Ticket,lease?:Lease,active:string[],signal:AbortSignal,resume:boolean,serial:boolean}} options */
async function request(ctx, { proof, lease, active, signal, resume, serial }) {
  const headers = {
    'X-OpenRelay-Expected-Principal': ctx.identity.principal_id,
    ...(lease && { 'X-OpenRelay-Receiver': lease.fence }),
  };
  const pickup = (/** @type {boolean} */ retry) =>
    ctx.api(route('next_delivery'), {
      body: { ...proof, wait_ms: retry ? 0 : 20000, active, serial, resume: resume || retry },
      headers,
      signal,
    });
  try {
    return await pickup(false);
  } catch (error) {
    if (signal.aborted) return;
    if ([404, 405, 429, 501].includes(error.status))
      return { state: resume ? 'uncertain' : 'unsupported' };
    if (permanent(error.status)) throw error;
  }
  // Resolve the original proof with one non-waiting call. A proxy that
  // rejects long polls must not trap the normal mailbox in a retry loop.
  await pause(500, signal);
  if (signal.aborted) return;
  try {
    const reply = await pickup(true);
    return reply.state === 'idle' ? { state: 'uncertain' } : reply;
  } catch {
    return { state: 'uncertain' };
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
  const lease = await ctx.api(route('take_receiver_lease'), { headers, signal, body: { holder } });
  if (lease.acquired)
    await ctx.api(route('release_receiver_lease'), {
      headers,
      signal,
      body: { holder, fence: lease.fence },
    });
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
  /** @param {Context} ctx @param {Engine} engine @param {AbortSignal} stopped */
  constructor(ctx, engine, stopped) {
    this.ctx = ctx;
    this.engine = engine;
    this.stopped = stopped;
    this.file = ctx.at('next.json');
    this.identity = { principal_id: ctx.identity.principal_id, url: ctx.identity.url };
    this.capacity = engine.runner.isolated_workspace === true ? 2 : 1;
    /** @type {Map<string,Promise<void>>} */
    this.active = new Map();
    /** @type {Lease|undefined} */
    this.lease = undefined;
    /** @type {Awaited<ReturnType<typeof takeLock>>} */
    this.unlock = null;
    this.failed = false;
    this.reporting = Promise.resolve();
    this.connected = false;
    /** @type {Ticket|undefined} */
    this.uncertain = undefined;
    this.supported = true;
  }
  async releaseCheck() {
    await this.reporting;
    await this.unlock?.();
    this.unlock = null;
  }
  /** @param {boolean} idle */
  async ticket(idle) {
    if (idle) await this.releaseCheck();
    const saved = await readJSON(this.file);
    if (saved) {
      if (saved.url !== this.identity.url || saved.principal_id !== this.identity.principal_id)
        throw Error('Pending pickup belongs to a different connection.');
      return { proof: saved.proof, resume: true };
    }
    const release = this.lease && idle ? await this.lease.release(true) : undefined;
    if (release) this.lease = undefined;
    const proof = { holder: this.lease?.holder ?? randomUUID(), attempt: randomUUID(), release };
    await writeState(this.file, { ...this.identity, proof });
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
    while (!this.unlock) {
      signal.throwIfAborted();
      this.unlock = await takeLock(ctx.at('lock.json'));
      if (!this.unlock) await pause(100, signal);
    }
    const run = await preparePickup(drain, pickup, proof.attempt);
    await rm(this.file);
    if (!run) {
      this.failed = true;
      return;
    }
    if (this.active.size >= this.capacity) await Promise.race(this.active.values());
    await validate(ctx, engine);
    signal.throwIfAborted();
    this.launch(pickup, run);
  }
  /** @param {Pickup} pickup @param {NonNullable<Awaited<ReturnType<typeof preparePickup>>>} run */
  launch(pickup, run) {
    const checked_at = new Date().toISOString();
    const id = pickup.message.id;
    const work = run()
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
            this.failed = true;
          });
      })
      .catch(() => {
        this.failed = true;
      })
      .finally(() => this.active.delete(id));
    this.active.set(id, work);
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
  async step() {
    const { ctx, engine, stopped } = this;
    await validate(ctx, engine);
    // A turn may finish while the proof is written. Use one snapshot for
    // both the lease handoff and server-side wait condition.
    const active = [...this.active.keys()];
    const { proof, resume } = await this.ticket(!active.length);
    const result = await request(ctx, {
      proof,
      lease: this.lease,
      active,
      signal: this.lease?.signal ?? stopped,
      resume,
      serial: this.capacity === 1,
    });
    if (!result) return false;
    if (result.state === 'uncertain') {
      this.uncertain = proof;
      this.supported = false;
      return false;
    }
    if (result.state === 'unsupported') {
      this.supported = false;
      await rm(this.file);
      return false;
    }
    if (!this.connected) {
      this.connected = true;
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
      await Promise.all(this.active.values());
      return true;
    }
    if (state === 'busy') await pause(1000, this.stopped);
    return ['idle', 'busy', 'limited'].includes(state);
  }
  async run() {
    try {
      while (!this.stopped.aborted && !this.failed) {
        if (this.active.size >= 2) await Promise.race(this.active.values());
        else if (!(await this.step())) break;
      }
    } finally {
      await Promise.all(this.active.values());
      await this.releaseCheck();
      // An unfinished second pickup may need the same holder on restart.
      await this.lease?.release(Boolean(await readJSON(this.file)));
    }
    if (this.uncertain && !this.stopped.aborted) {
      await reconcile(this.ctx, this.uncertain, this.stopped);
      await rm(this.file);
    }
  }
}

/** @param {Context} ctx @param {Engine} engine @param {AbortSignal} stopped */
export async function watchNative(ctx, engine, stopped) {
  const receiver = new Receiver(ctx, engine, stopped);
  await receiver.run();
  return receiver.supported;
}

// @ts-check
// listen foreground and listen watch. Foreground supervises a process-managed listener under
// supervisor-lock.json. Installed units and the supervisor run listen watch beside the periodic
// timer or supervisor tick, under realtime-lock.json. Native listeners use waiting pickup.
// Independent listeners and older servers use the optional outbound SSE wake
// stream (GET /api/v1/receiver/events) and runs a check whenever one is requested (a timer
// check forwarded to its native runtime, or an SSE wake hint), retrying failures with backoff.
import { supervise, serveChecks } from './process.mjs';
import { watchNative } from './native-watch.mjs';
import { NativeRuntime } from './native-runtime.mjs';
import { InterruptedMailbox } from './native-mailbox.mjs';
import { InterruptedTurn } from './native-peer.mjs';
import { startEventStream } from './event-stream.mjs';
import { backoff, pause, waitForLockChange, writeState } from '../shared/private-state.mjs';
import { retryAfterDelay } from '../shared/transport.mjs';
import { readJSON, locked, connectionEnv } from './context.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */

// Both the supervisor and its watch must agree when the first periodic
// check is due. Only an isolated test fixture shortens the installed interval.
/** @param {ListenerContext} ctx */
function periodMs(ctx) {
  if (!ctx.settings) throw Error('No listener installed for this profile.');
  return Number(ctx.env.OPENRELAY_TEST_LISTEN_PERIOD_MS) || ctx.settings.every_seconds * 1000;
}
/**
 * listen foreground: supervise a process-managed listener in this process.
 * @param {ListenerContext} ctx
 */
export async function foreground(ctx) {
  const { root, profile, cli, hostEnv } = ctx;
  const everySeconds = periodMs(ctx) / 1000;
  if (!ctx.processManaged) throw Error('Foreground supervising requires --manager process.');
  return locked(ctx.at('supervisor-lock.json'), () =>
    supervise({ root, profile, cli, env: hostEnv, everySeconds }),
  );
}
/** @param {{more_available?:boolean, success?:boolean}} value @param {number|undefined} resumeAt */
function afterCheck(value, resumeAt) {
  // The drain only advertises another page after making progress.
  if (value?.more_available) return { retry: 0 };
  if (value?.success && resumeAt !== undefined)
    return { retry: Math.max(0, resumeAt - Date.now()), resumeAt };
  return { retry: null };
}
/** @param {import('../shared/transport.mjs').Refusal} error */
const mailboxCooldown = (error) =>
  retryAfterDelay(error.retryAfter) || (error.status === 429 ? 30000 : 0);
/** @param {import('../shared/transport.mjs').Refusal} error @param {number} failures
 * @param {{native:boolean,stopped:AbortSignal,wake:AbortSignal,connected:()=>boolean}} watch */
async function afterFailure(error, failures, { native, stopped, wake, connected }) {
  // A disabled or broken stream cannot wake us about other messages.
  // Only retry a mailbox scan if we know exactly which turns to exclude.
  if (native && error instanceof InterruptedMailbox) {
    const signal = AbortSignal.any([stopped, wake]);
    // A healthy stream will request a check. No polling of a host or an
    // idle mailbox while it is connected. Forwarded checks still run.
    do {
      await pause(backoff(failures, 2000, 15000), signal);
    } while (!signal.aborted && !error.retryClaims && connected());
    return { retry: 0, deferred: error.ids };
  }
  if (error instanceof InterruptedTurn) return { retry: null };
  const cooldown = mailboxCooldown(error);
  // A wake cannot shorten the mailbox server's Retry-After.
  if (cooldown) await pause(cooldown, stopped);
  return { retry: cooldown ? 0 : backoff(failures, 1000, 60000) };
}
/** @param {number | undefined} handoff */
const readyToResume = (handoff) => handoff !== undefined && Date.now() >= handoff;
// A timer check or install can release the lock just after a wake. Request
// another exclusive check on release, or after a second if the event is lost.
/** @param {string} path @param {AbortSignal} stopped @param {AbortController} wake */
async function wakeOnRelease(path, stopped, wake) {
  await waitForLockChange(path, AbortSignal.any([stopped, wake.signal]), 1000);
  wake.abort();
}
/**
 * The delivery loop. After each check it waits for the next request, watches for release when
 * another process holds the check lock, or retries a failure with backoff. Requests that arrive
 * while a check runs are served together by the next one.
 * @param {AbortSignal} stopped
 * @param {string} lockPath
 * @param {(deferred?: ReadonlySet<string>) => Promise<any>} check
 */
function deliveries(stopped, lockPath, check) {
  let wake = new AbortController();
  let forwarded = false;
  /** @type {import('../shared/transport.mjs').Refusal | undefined} */
  let handoffError;
  return {
    /** Asks for a check; its failure is recorded by the check and retried by the loop. */
    request: () => wake.abort(),
    forward: () => {
      forwarded = true;
      wake.abort();
    },
    get signal() {
      return wake.signal;
    },
    check() {
      forwarded = false;
      wake = new AbortController();
      return check().catch((error) => {
        // Carry the failed recovery into fallback. A second immediate
        // scan would repeat session recovery or violate Retry-After.
        handoffError = error;
        return null;
      });
    },
    /** @param {number|null} retry Delay until the first check if no wake arrives.
     * @param {number|undefined} resumeAt After a successful drain, try waiting pickup again at this time.
     * @param {() => boolean} connected */
    async run(retry, resumeAt, connected) {
      let handoff;
      /** @type {ReadonlySet<string> | undefined} */
      let deferred;
      let failures = 0;
      const watch = { native: resumeAt !== undefined, stopped, connected };
      /** @param {import('../shared/transport.mjs').Refusal} error */
      const failed = async (error) => {
        const next = await afterFailure(error, failures++, { ...watch, wake: wake.signal });
        retry = next.retry;
        deferred = next.deferred ?? deferred;
      };
      if (handoffError) {
        await failed(handoffError);
        handoffError = undefined;
      } else if (resumeAt !== undefined) wake.abort();
      for (;;) {
        await pause(retry, AbortSignal.any([stopped, wake.signal]));
        if (stopped.aborted || readyToResume(handoff)) return;
        if (forwarded) deferred = undefined;
        forwarded = false;
        handoff = undefined;
        wake = new AbortController();
        try {
          const value = await check(deferred);
          if (value?.skipped) {
            await wakeOnRelease(lockPath, stopped, wake);
            continue;
          }
          const next = afterCheck(value, resumeAt);
          retry = next.retry;
          handoff = next.resumeAt;
          failures = 0;
          deferred = undefined;
        } catch (error) {
          await failed(error);
        }
      }
    },
  };
}
/**
 * The resident native runtime for a native recipe, or null.
 * @param {ListenerContext} ctx
 * @param {string} runnerFile
 * @param {AbortSignal} signal
 */
async function residentRuntime(ctx, runnerFile, signal) {
  const recipe = await readJSON(runnerFile);
  return recipe?.mode === 'native'
    ? new NativeRuntime({
        runner: recipe,
        root: ctx.root,
        identity: ctx.identity,
        env: connectionEnv(ctx),
        signal,
      })
    : null;
}
// Once receipt recovery clears the mailbox, resume waiting on the same
// warm engine. An older server or unresolved interruption uses SSE.
/** @param {ListenerContext} ctx @param {NativeRuntime} engine @param {ReturnType<typeof deliveries>} delivery */
async function receive(ctx, engine, delivery) {
  const stop = engine.signal;
  if (!stop) return;
  /** @type {Parameters<typeof watchNative>[2]} */
  const watch = { stopped: stop, recheck: delivery.signal };
  while (!stop.aborted) {
    watch.recheck = delivery.signal;
    if (!watch.recheck.aborted && !(await watchNative(ctx, engine, watch))) break;
    if (stop.aborted) return;
    // A forwarded check can race a refusal. It may inspect the mailbox
    // immediately, but it cannot shorten the server's pickup cooldown.
    if (watch.retryAt !== undefined) break;
    const result = await delivery.check();
    if (!result?.success) break;
  }
  return watch;
}
/**
 * A process supervisor waits a full interval before its first periodic check.
 * Give an independent stream one second to send ready. An earlier wake replaces
 * that timeout, so a healthy connection still prompts exactly one startup check.
 * @param {ListenerContext} ctx @param {NativeRuntime|null} engine
 */
function startupDelay(ctx, engine) {
  if (!ctx.processManaged || engine || ctx.env.OPENRELAY_EVENT_STREAM === '0') return null;
  // Do not race a periodic check that will already run within this window.
  return periodMs(ctx) > 1000 ? 1000 : null;
}
// The same runtime owns both transports. Close the stream and finish any
// in-flight check before asking the server for another waiting claim.
/** @param {ListenerContext} ctx @param {NativeRuntime|null} engine
 * @param {{signal:AbortSignal,delivery: ReturnType<typeof deliveries>}} loop */
async function listen(ctx, engine, { signal, delivery }) {
  const cooldown = { until: 0 };
  let failures = 0;
  while (!signal.aborted) {
    let resumeAt;
    if (engine && ctx.env.OPENRELAY_EVENT_STREAM !== '0') {
      const last = await receive(ctx, engine, delivery);
      if (signal.aborted) return;
      if (last?.connected) failures = 0;
      resumeAt = Math.max(last?.retryAt ?? 0, Date.now() + backoff(failures++, 1000, 30000));
    }
    const stream = startEventStream({
      identity: ctx.identity,
      env: ctx.env,
      signal,
      cooldown,
      onWork: delivery.request,
      onIssue: (issue) =>
        writeState(ctx.at('stream.json'), {
          principal_id: ctx.identity.principal_id,
          url: ctx.identity.url,
          issue,
        }),
    });
    try {
      await delivery.run(startupDelay(ctx, engine), resumeAt, stream.connected);
    } finally {
      await stream.close();
    }
  }
}
/**
 * listen watch. `runCheck` runs one listen run check in this process; it reads the profile and
 * settings again, and a native recipe's check uses this watch's resident runtime.
 * @param {ListenerContext} ctx
 * @param {(engine: NativeRuntime | null, deferred?: ReadonlySet<string>) => Promise<any>} runCheck
 */
export async function watch(ctx, runCheck) {
  const { settings } = ctx;
  if (!settings) throw new Error('No listener installed for this profile.');
  return locked(ctx.at('realtime-lock.json'), async () => {
    const controller = new AbortController(),
      stop = () => controller.abort();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const engine = await residentRuntime(ctx, settings.runner_file, controller.signal);
    const delivery = deliveries(controller.signal, ctx.at('lock.json'), (deferred) =>
      runCheck(engine, deferred),
    );
    const stopHost = engine
      ? await serveChecks(ctx.root, delivery.forward)
      : await serveChecks(ctx.root, delivery.request, 'more').catch(() => null);
    // Independent listeners can still receive hints and run periodic checks
    // on hosts without local sockets. Stay alive even if SSE is disabled too.
    const keepAlive = setInterval(() => {}, 60000);
    try {
      await listen(ctx, engine, { signal: controller.signal, delivery });
      return { stopped: true };
    } finally {
      clearInterval(keepAlive);
      controller.abort();
      await stopHost?.();
      await engine?.close();
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  });
}

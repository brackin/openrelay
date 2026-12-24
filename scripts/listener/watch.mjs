// @ts-check
// listen foreground and listen watch. Foreground supervises a process-managed listener under
// supervisor-lock.json. Installed units and the supervisor run listen watch beside the periodic
// timer or supervisor tick, under realtime-lock.json. There is no push stream: it is one
// delivery loop that runs a check whenever one is requested (a timer check forwarded to its
// native runtime, or a signed direct hint), retries failures with backoff, and meanwhile sends
// due scheduled messages once a second.
import { supervise, serveChecks } from './process.mjs';
import { NativeRuntime } from './native-runtime.mjs';
import { startDirect } from './direct-delivery.mjs';
import { startEventStream } from './event-stream.mjs';
import { requestJSON } from '../shared/transport.mjs';
import { backoff, pause } from '../shared/private-state.mjs';
import { readJSON, locked, connectionEnv } from './context.mjs';
import { flushScheduled } from './outbox.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./check.mjs').CheckResult} CheckResult */
/**
 * A requested check, settled with that check's result.
 * @typedef {{ promise: Promise<CheckResult>, resolve: (result: CheckResult) => void, reject: (reason?: unknown) => void }} CheckRequest
 */

// An interrupted native acceptance needs inspection, never an automatic rerun.
const NEEDS_INSPECTION =
  /acceptance was interrupted|already exists without a completed result|Inspect.*session before retrying/;

/**
 * listen foreground: supervise a process-managed listener in this process.
 * @param {ListenerContext} ctx
 */
export async function foreground(ctx) {
  const { settings, root, profile, cli, hostEnv } = ctx;
  if (!settings) throw Error('No listener installed for this profile.');
  if (!ctx.processManaged) throw Error('Foreground supervising requires --manager process.');
  // Only an isolated test fixture shortens the periodic check; installed settings never do.
  const everySeconds =
    Number(ctx.env.OPENRELAY_TEST_LISTEN_PERIOD_MS) / 1000 || settings.every_seconds;
  return locked(ctx.at('supervisor-lock.json'), () =>
    supervise({ root, profile, cli, env: hostEnv, everySeconds }),
  );
}
/**
 * Check requests. Requests that arrive while a check runs are served together by the next one.
 */
function checkRequests() {
  /** @type {CheckRequest | null} */
  let requested = null,
    wake = new AbortController();
  return {
    /** Asks for a check and wakes the loop; resolves with that check's result. */
    request: () => {
      requested ??= Promise.withResolvers();
      wake.abort();
      return requested.promise;
    },
    /**
     * Unless a request is already waiting (null), the wait for one, for `retry` milliseconds
     * (null: no limit), or until the watch stops.
     * @param {number | null} retry
     * @param {AbortSignal} stopped
     */
    next: (retry, stopped) =>
      requested ? null : pause(retry, AbortSignal.any([stopped, wake.signal])),
    /** Takes the waiting request, if any, so later requests wait for the next check. */
    take: () => {
      const served = requested;
      requested = null;
      wake = new AbortController();
      return served;
    },
  };
}
/**
 * The delivery loop. After each check it waits for the next request, looks again shortly when
 * another process holds the check lock, or retries a failure with backoff.
 * @param {AbortSignal} stopped
 * @param {ReturnType<typeof checkRequests>} requests
 * @param {() => Promise<any>} check
 */
async function deliver(stopped, requests, check) {
  /** @type {number | null} */
  let retry = null;
  for (let failures = 0; !stopped.aborted;) {
    const idle = requests.next(retry, stopped);
    if (idle) await idle;
    if (stopped.aborted) break;
    const served = requests.take();
    try {
      const value = await check();
      served?.resolve(value);
      if (value?.skipped) retry = 1000;
      else {
        retry = null;
        failures = 0;
      }
    } catch (error) {
      served?.reject(error);
      retry = NEEDS_INSPECTION.test(error.message) ? null : backoff(failures++, 1000, 60000);
    }
  }
}
/**
 * The resident native runtime for a native recipe, or null.
 * @param {ListenerContext} ctx
 * @param {string} runnerFile
 * @param {AbortSignal} signal
 */
async function residentRuntime(ctx, runnerFile, signal) {
  const recipe = await readJSON(runnerFile, null);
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
/**
 * Direct ingress, when it starts. Optional ingress must never disable outbound receiving.
 * @param {ListenerContext} ctx
 * @param {AbortSignal} signal
 * @param {() => unknown} onWork
 */
async function optionalDirect(ctx, signal, onWork) {
  try {
    return await startDirect({
      identity: ctx.identity,
      root: ctx.root,
      env: ctx.env,
      signal,
      onWork,
      request: requestJSON,
    });
  } catch {
    return { close: async () => {} };
  }
}
/**
 * listen watch. `runCheck` runs one listen run check in this process; it reads the profile and
 * settings again, and a native recipe's check uses this watch's resident runtime.
 * @param {ListenerContext} ctx
 * @param {(engine: NativeRuntime | null) => Promise<any>} runCheck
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
    const requests = checkRequests();
    const stopHost = engine ? await serveChecks(ctx.root, requests.request) : null;
    const direct = await optionalDirect(ctx, controller.signal, requests.request);
    const stream = startEventStream({
      identity: ctx.identity,
      env: ctx.env,
      signal: controller.signal,
      onWork: requests.request,
    });
    // Local outbox checks do not poll the cloud or invoke models.
    const scheduled = setInterval(() => void flushScheduled(ctx).catch(() => {}), 1000);
    try {
      await deliver(controller.signal, requests, () => runCheck(engine));
      return { stopped: true };
    } finally {
      controller.abort();
      clearInterval(scheduled);
      await stream.close();
      await direct.close();
      await stopHost?.();
      await engine?.close();
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  });
}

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
import { InterruptedTurn } from './native-peer.mjs';
import { startEventStream } from './event-stream.mjs';
import { backoff, pause, writeState } from '../shared/private-state.mjs';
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
/**
 * The delivery loop. After each check it waits for the next request, looks again shortly when
 * another process holds the check lock, or retries a failure with backoff. Requests that arrive
 * while a check runs are served together by the next one.
 * @param {AbortSignal} stopped
 * @param {() => Promise<any>} check
 */
function deliveries(stopped, check) {
  let wake = new AbortController();
  return {
    /** Asks for a check; its failure is recorded by the check and retried by the loop. */
    request: () => wake.abort(),
    get signal() {
      return wake.signal;
    },
    check() {
      wake = new AbortController();
      return check();
    },
    /** @param {number|null} retry Delay until the first check if no wake arrives. */
    async run(retry) {
      for (let failures = 0; ;) {
        await pause(retry, AbortSignal.any([stopped, wake.signal]));
        if (stopped.aborted) return;
        wake = new AbortController();
        try {
          const value = await check();
          const skipped = value?.skipped;
          retry = skipped || value?.more_available ? 1000 : null;
          if (!skipped) failures = 0;
        } catch (error) {
          // Only a person can settle an interrupted turn. Checking again soon would not help.
          retry = error instanceof InterruptedTurn ? null : backoff(failures++, 1000, 60000);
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
  const watch = { stopped: stop, recheck: delivery.signal };
  while (!stop.aborted) {
    watch.recheck = delivery.signal;
    if (!watch.recheck.aborted && !(await watchNative(ctx, engine, watch))) return;
    if (stop.aborted) return;
    const result = await delivery.check().catch(() => null);
    if (!result?.success) return;
  }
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
    const delivery = deliveries(controller.signal, () => runCheck(engine));
    const stopHost = engine ? await serveChecks(ctx.root, delivery.request) : null;
    let stream;
    // Keep the resident watch process alive until SIGTERM/SIGINT even when SSE is unsupported
    // or disabled and no native runtime socket holds a ref'd handle.
    const keepAlive = setInterval(() => {}, 60000);
    try {
      if (engine && ctx.env.OPENRELAY_EVENT_STREAM !== '0') {
        await receive(ctx, engine, delivery);
        if (controller.signal.aborted) return { stopped: true };
        delivery.request();
      }
      stream = startEventStream({
        identity: ctx.identity,
        env: ctx.env,
        signal: controller.signal,
        onWork: delivery.request,
        onIssue: (issue) =>
          writeState(ctx.at('stream.json'), {
            principal_id: ctx.identity.principal_id,
            url: ctx.identity.url,
            issue,
          }),
      });
      await delivery.run(startupDelay(ctx, engine));
      return { stopped: true };
    } finally {
      clearInterval(keepAlive);
      controller.abort();
      await stream?.close();
      await stopHost?.();
      await engine?.close();
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  });
}

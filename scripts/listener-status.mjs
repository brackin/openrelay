// @ts-check
// listen status, start/stop/restart and remove. Status only reads: the supervisor or the
// systemd units, the direct-delivery state and the identity-bound state files. The controls
// drive the private supervisor and are refused for systemd listeners. Remove stops the
// listener before taking lock.json, so a running check finishes first, then deletes the units
// and the settings; the private identity, recipe and queue stay.
import { rm } from 'node:fs/promises';
import { processStatus, startProcess, stopProcess } from './listener-process.mjs';
import { clearDirectState } from './direct-delivery.mjs';
import { readJSON, locked, identityState } from './listener-context.mjs';
import { timerState, unitState, stopUnits, deleteUnits, systemctl } from './listener-units.mjs';
import { queue, waiting } from './listener-outbox.mjs';

/** @typedef {import('./listener-context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./listener-process.mjs').SupervisorStatus} SupervisorStatus */

/**
 * Whether the watch process runs: systemd's -realtime.service, or the supervisor's worker. It
 * hosts direct ingress, the native runtime and scheduled sends; the name is historical.
 * @param {ListenerContext} ctx
 * @param {SupervisorStatus | null} managed
 */
const watchRunning = (ctx, managed) =>
  managed
    ? managed.watch_active
    : Boolean(ctx.settings?.realtime) && unitState(ctx, 'is-active', ctx.units.watch) === 'active';
/**
 * The published direct-delivery state. Terminal states (disabled opt-out, cleared listener) stay
 * authoritative; only a crash-stale active attempt is rewritten as stopped.
 * @param {any} direct
 * @param {boolean} watchActive
 */
function settleDirect(direct, watchActive) {
  if (direct && !watchActive && !['stopped', 'disabled', 'cleared'].includes(direct.state)) {
    direct.available = false;
    direct.state = 'stopped';
    direct.endpoint = null;
  }
  return direct;
}
/**
 * Whether the listener is installed, running and enabled at boot.
 * @param {ListenerContext} ctx
 * @param {SupervisorStatus | null} managed
 * @param {string | null} timer The timer's is-active answer.
 */
function installation(ctx, managed, timer) {
  const { settings } = ctx;
  return {
    installed: Boolean(settings),
    active: managed ? managed.active : timer === 'active',
    enabled: managed
      ? managed.active
      : timer !== null && unitState(ctx, 'is-enabled', ctx.units.timer) === 'enabled',
    task_id: settings ? (managed ? ctx.unit + '.process' : ctx.units.timer) : null,
    interval_seconds: settings?.every_seconds || null,
  };
}
/**
 * listen status. The reads and systemctl calls run in the order of the reported fields.
 * @param {ListenerContext} ctx
 */
export async function status(ctx) {
  const { settings, at } = ctx;
  const managed = ctx.processManaged ? await processStatus(ctx.root) : null,
    timer = timerState(ctx);
  const watchActive = watchRunning(ctx, managed);
  const direct = settleDirect(await readJSON(at('direct-state.json'), null), watchActive);
  const queued = (await queue(ctx)).filter(waiting);
  return {
    manager: settings?.manager || 'systemd',
    persistence: ctx.processManaged ? 'host_lifetime' : 'service_manager',
    process: managed,
    receiving_transport: 'periodic',
    realtime: { ...(direct ? { direct } : {}), active: watchActive },
    delivery_mode: settings?.delivery_mode || 'independent',
    last_wake_check: await identityState(ctx, at('last-wake.json')),
    ...installation(ctx, managed, timer),
    last_check: await identityState(ctx, ctx.paths.status),
    last_model_check: await identityState(ctx, at('last-model.json')),
    queued: queued.length,
    failed_queued: queued.filter((j) => j.last_error).length,
  };
}
/**
 * listen start, stop and restart for a process-managed listener.
 * @param {ListenerContext} ctx
 * @param {'start' | 'stop' | 'restart'} action
 */
export async function control(ctx, action) {
  if (!ctx.processManaged) throw Error('Use these controls with an installed process listener.');
  if (action !== 'start') await stopProcess(ctx.root);
  if (action === 'stop') return { stopped: true, identity_and_schedule_preserved: true };
  const managed = await startProcess({
    root: ctx.root,
    profile: ctx.profile,
    cli: ctx.cli,
    env: ctx.hostEnv,
  });
  return { active: managed.active, manager: 'process', task_id: ctx.unit + '.process' };
}
/**
 * After the CLI's files were updated: restarts a running listener so it runs the new code. A
 * process listener restarts its supervisor; a systemd listener restarts its long-running watch
 * (the timer already starts a fresh check each time). A stopped listener stays stopped.
 * @param {ListenerContext} ctx
 */
export async function restartRunning(ctx) {
  if (!ctx.settings) return { installed: false, restarted: false };
  if (ctx.processManaged) {
    if (!(await processStatus(ctx.root)).active)
      return { installed: true, manager: 'process', restarted: false };
    await control(ctx, 'restart');
    return { installed: true, manager: 'process', restarted: true };
  }
  if (!watchRunning(ctx, null)) return { installed: true, manager: 'systemd', restarted: false };
  systemctl(ctx, Boolean(ctx.settings.system), 'restart', ctx.units.watch);
  return { installed: true, manager: 'systemd', restarted: true };
}
/**
 * listen remove.
 * @param {ListenerContext} ctx
 */
export async function remove(ctx) {
  const { settings } = ctx;
  if (ctx.processManaged) await stopProcess(ctx.root);
  else if (settings) stopUnits(ctx, settings);
  return locked(ctx.at('lock.json'), async () => {
    if (settings && settings.manager !== 'process') await deleteUnits(ctx, settings);
    await rm(ctx.paths.settings, { force: true });
    // The removed listener owned its direct receiver; clear that state so listen
    // status never reports a stale tunnel. The private identity stays untouched.
    await clearDirectState(ctx.root);
    return { removed: true, queued_messages_preserved: true };
  });
}

// @ts-check
// listen status, start/stop/restart and remove. Status only reads: the supervisor or the
// systemd units and the identity-bound state files. The controls drive the private supervisor
// and are refused for systemd listeners. Remove stops the listener before taking lock.json,
// so a running check finishes first, then deletes the units and the settings; the private
// identity and recipe stay.
import { rm } from 'node:fs/promises';
import { processStatus, startProcess, stopProcess } from './process.mjs';
import { locked, identityState, insideOwnTurn } from './context.mjs';
import { timerState, unitState, stopUnits, deleteUnits, systemctl } from './units.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./process.mjs').SupervisorStatus} SupervisorStatus */

/**
 * Whether the watch process runs: systemd's -realtime.service, or the supervisor's worker. It
 * hosts the outbound SSE wake stream and native runtime; the name is historical.
 * @param {ListenerContext} ctx
 * @param {SupervisorStatus | null} managed
 */
const watchRunning = (ctx, managed) =>
  managed
    ? managed.watch_active
    : Boolean(ctx.settings?.realtime) && unitState(ctx, 'is-active', ctx.units.watch) === 'active';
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
/** @param {ListenerContext} ctx @param {boolean} active */
async function streamStatus(ctx, active) {
  const issue =
    active &&
    ctx.env.OPENRELAY_EVENT_STREAM !== '0' &&
    (await identityState(ctx, ctx.at('stream.json')))?.issue;
  return { active, ...(issue ? { issue } : {}) };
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
  const realtime = await streamStatus(ctx, watchActive);
  return {
    manager: settings?.manager || 'systemd',
    persistence: ctx.processManaged ? 'host_lifetime' : 'service_manager',
    process: managed,
    receiving_transport: 'periodic',
    realtime,
    delivery_mode: settings?.delivery_mode || 'independent',
    ...installation(ctx, managed, timer),
    last_check: await identityState(ctx, ctx.paths.status),
    last_model_check: await identityState(ctx, at('last-model.json')),
  };
}
// Restarting stops the listener's workers first, including the turn that asked.
const ownTurn =
  'This listener is running the current turn, so it was not restarted. Run listen restart from another session.';
/**
 * listen start, stop and restart for a process-managed listener.
 * @param {ListenerContext} ctx
 * @param {'start' | 'stop' | 'restart'} action
 */
export async function control(ctx, action) {
  if (!ctx.processManaged) throw Error('Use these controls with an installed process listener.');
  if (action === 'restart' && insideOwnTurn(ctx)) throw Error(ownTurn);
  if (action !== 'start') await stopProcess(ctx.root);
  if (action === 'stop') return { stopped: true, identity_and_schedule_preserved: true };
  const managed = await startProcess(ctx);
  return { active: managed.active, manager: 'process', task_id: ctx.unit + '.process' };
}
/**
 * After the CLI's files were updated: restarts a running listener so it runs the new code. A
 * process listener restarts its supervisor; a systemd listener restarts its long-running watch
 * (the timer already starts a fresh check each time). A stopped listener stays stopped, and one
 * running this very turn keeps its current code until it restarts.
 * @param {ListenerContext} ctx
 */
export async function restartRunning(ctx) {
  if (!ctx.settings) return { installed: false, restarted: false };
  if (insideOwnTurn(ctx)) return { installed: true, restarted: false, next: ownTurn };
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
    return { removed: true };
  });
}

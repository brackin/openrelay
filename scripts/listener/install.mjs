// @ts-check
// listen install, under lock.json. Every check runs before the first write: the process
// manager, the runner recipe and its timeout, the interval, the existing installation and the
// authenticated identity. Then it writes, in this order: the unit directory (systemd), the
// recipe (runner.json) and the PATH launcher (bin/openrelay); then either stops the old
// supervisor, saves the settings and starts a new one, or writes the units, saves the settings
// and starts the units.
import { writeFile, mkdir, chmod } from 'node:fs/promises';
import { writeState as privateWrite } from '../shared/private-state.mjs';
import { systemdAvailable, startProcess, stopProcess } from './process.mjs';
import { interval, locked, verifyIdentity } from './context.mjs';
import { checkRunnerFlags, installRunner, runnerTimeout } from './recipes.mjs';
import { unitDirectory, writeUnits, startUnits } from './units.mjs';
import { shellQuote } from '../shared/executables.mjs';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */
/** @typedef {import('./context.mjs').ListenerSettings} ListenerSettings */
/**
 * What install writes.
 * @typedef {{ manager: 'systemd' | 'process', system: boolean, seconds: number, timeout: number, directory: string, mode: ListenerSettings['delivery_mode'] }} InstallPlan
 */

/** @param {import('./context.mjs').AutomationFlags} f */
function requestedManager(f) {
  const requested = f.manager || 'auto';
  if (!['auto', 'systemd', 'process'].includes(requested))
    throw Error('Use --manager auto, systemd or process.');
  if (requested === 'process' && f.system)
    throw Error('--system requires --manager systemd; omit --system for a background process.');
  return requested;
}
/** Check options without touching the host or creating files for skill --install --listen.
 * @param {import('./context.mjs').AutomationFlags} f
 */
export function validateInstallFlags(f) {
  checkRunnerFlags(f);
  requestedManager(f);
  interval(f.every);
}
/**
 * The requested process manager; auto prefers a usable systemd.
 * @param {NodeJS.ProcessEnv} env
 * @param {import('./context.mjs').AutomationFlags} f
 */
function chooseManager(env, f) {
  const requested = requestedManager(f);
  const system = Boolean(f.system),
    manager = /** @type {InstallPlan['manager']} */ (
      requested === 'auto' ? (systemdAvailable(system, env) ? 'systemd' : 'process') : requested
    );
  if (manager === 'systemd' && !systemdAvailable(system, env))
    throw Error(
      'No usable systemd manager. Use --manager process or your runtime native scheduler.',
    );
  if (manager === 'process' && system)
    throw Error('--system requires --manager systemd; omit --system for a background process.');
  return { system, manager };
}
/**
 * A reinstall keeps the existing process manager and unit scope.
 * @param {ListenerSettings | null} settings
 * @param {{ manager: string, system: boolean }} requested
 */
function keepInstallation(settings, { manager, system }) {
  if (settings && (settings.manager || 'systemd') !== manager)
    throw Error('Remove the existing listener before changing its process manager.');
  if (settings && settings.system !== system)
    throw new Error('Remove the existing listener before changing between user and system units.');
}
/**
 * The listener's processes find this client first on PATH through bin/openrelay.
 * @param {ListenerContext} ctx
 */
async function writeLauncher(ctx) {
  await mkdir(ctx.at('bin'), { recursive: true, mode: 0o700 });
  const launcher = ctx.at('bin/openrelay');
  await writeFile(
    launcher,
    '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(ctx.cli) + ' "$@"\n',
    { mode: 0o700 },
  );
  await chmod(launcher, 0o700);
}
/**
 * Saves listener.json. A new installation starts without the previous binding's wake receipts.
 * @param {ListenerContext} ctx
 * @param {InstallPlan} plan
 * @param {{ unit_directory?: string }} extra
 */
async function save(ctx, plan, extra) {
  await privateWrite(ctx.paths.settings, {
    unit_prefix: 'openrelay',
    every_seconds: plan.seconds,
    system: plan.system,
    manager: plan.manager,
    ...extra,
    runner_file: ctx.at('runner.json'),
    realtime: true,
    delivery_mode: plan.mode,
  });
}
/**
 * Replaces any running supervisor with one for the new settings.
 * @param {ListenerContext} ctx
 * @param {InstallPlan} plan
 */
async function installProcess(ctx, plan) {
  const { root, profile, cli, hostEnv } = ctx;
  await stopProcess(root);
  await save(ctx, plan, {});
  const managed = await startProcess({ root, profile, cli, env: hostEnv });
  return {
    installed: true,
    active: managed.active,
    manager: plan.manager,
    persistence: 'host_lifetime',
    task_id: ctx.unit + '.process',
    interval_seconds: plan.seconds,
    receiving_transport: 'periodic',
    profile_id: ctx.identity.principal_id,
    next: 'Use listen status and doctor to verify actual processing. A background process cannot survive host suspension or restart; use listen foreground under the host supervisor for reboot recovery.',
  };
}
/**
 * Writes the units, saves the settings, then starts the units.
 * @param {ListenerContext} ctx
 * @param {InstallPlan} plan
 */
async function installUnits(ctx, plan) {
  await writeUnits(ctx, plan);
  await save(ctx, plan, { unit_directory: plan.directory });
  startUnits(ctx, plan.system);
  return {
    installed: true,
    active: true,
    task_id: ctx.units.timer,
    interval_seconds: plan.seconds,
    receiving_transport: 'periodic',
    profile_id: ctx.identity.principal_id,
    next: 'Use listen status to inspect actual checks and model failures.',
  };
}
/**
 * Every check install makes before it writes anything; returns the recipe and the plan.
 * @param {ListenerContext} ctx
 * @param {import('./context.mjs').AutomationFlags} f
 */
async function prepare(ctx, f) {
  const { system, manager } = chooseManager(ctx.env, f);
  const runner = await installRunner(ctx.env, f);
  const timeout = runnerTimeout(runner);
  const seconds = interval(f.every);
  keepInstallation(ctx.settings, { manager, system });
  const actual = await verifyIdentity(ctx);
  if (actual.kind !== 'agent') throw new Error('Listener requires the matching Agent identity.');
  /** @type {InstallPlan} */
  const plan = {
    manager,
    system,
    seconds,
    timeout,
    directory: unitDirectory(ctx.env, system),
    mode: runner.mode === 'native' ? 'native' : 'independent',
  };
  return { runner, plan };
}
/**
 * @param {ListenerContext} ctx
 * @param {import('./context.mjs').AutomationFlags} f
 */
export const install = (ctx, f) =>
  locked(ctx.at('lock.json'), async () => {
    const { runner, plan } = await prepare(ctx, f);
    if (plan.manager === 'systemd') await mkdir(plan.directory, { recursive: true });
    await privateWrite(ctx.at('runner.json'), { ...runner, timeout_seconds: plan.timeout });
    await writeLauncher(ctx);
    return plan.manager === 'process' ? installProcess(ctx, plan) : installUnits(ctx, plan);
  });

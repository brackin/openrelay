// @ts-check
// listen install, under lock.json. Every check runs before the first write: the process
// manager, the runner recipe and its timeout, the interval, the existing installation and the
// authenticated identity. Then it writes, in this order: the unit directory (systemd), the
// recipe (runner.json) and the PATH launcher (bin/openrelay); then either stops the old
// supervisor, saves the settings and starts a new one, or writes the units, saves the settings
// and starts the units.
import { writeFile, mkdir, chmod } from 'node:fs/promises';
import { writeState } from '../shared/private-state.mjs';
import { systemdAvailable, startProcess, stopProcess } from './process.mjs';
import { interval, locked, verifyIdentity, readJSON } from './context.mjs';
import { checkRunnerFlags, installRunner, runnerTimeout, isolatedWorkspace } from './recipes.mjs';
import { unitDirectory, writeUnits, startUnits } from './units.mjs';
import { shellQuote } from '../shared/executables.mjs';

/** @import {AutomationFlags, ListenerContext, ListenerSettings} from './context.mjs' */
/**
 * What install writes.
 * @typedef {{ manager: 'systemd' | 'process', system: boolean, seconds: number, timeout: number, directory: string, mode: ListenerSettings['delivery_mode'] }} InstallPlan
 */

/** @param {AutomationFlags} f */
function requestedManager(f) {
  const requested = f.manager || 'auto';
  if (!['auto', 'systemd', 'process'].includes(requested))
    throw Error('Use --manager auto, systemd or process.');
  if (requested === 'process' && f.system)
    throw Error('--system requires --manager systemd; omit --system for a background process.');
  return requested;
}
/** Check options without touching the host or creating files for skill --install --listen.
 * @param {AutomationFlags} f
 */
export function validateInstallFlags(f) {
  checkRunnerFlags(f);
  requestedManager(f);
  interval(f.every);
}
/**
 * The requested process manager; auto prefers a usable systemd.
 * @param {NodeJS.ProcessEnv} env
 * @param {AutomationFlags} f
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
 * Stop the old supervisor or write the units, save settings, then start the new listener.
 * @param {ListenerContext} ctx
 * @param {InstallPlan} plan
 */
async function activate(ctx, plan) {
  const managed = plan.manager === 'process';
  if (managed) await stopProcess(ctx.root);
  else await writeUnits(ctx, plan);
  await writeState(ctx.paths.settings, {
    unit_prefix: 'openrelay',
    every_seconds: plan.seconds,
    system: plan.system,
    manager: plan.manager,
    ...(!managed && { unit_directory: plan.directory }),
    runner_file: ctx.at('runner.json'),
    realtime: true,
    delivery_mode: plan.mode,
  });
  let active = true;
  if (managed) active = (await startProcess(ctx)).active;
  else startUnits(ctx, plan.system);
  return {
    installed: true,
    active,
    ...(managed && { manager: plan.manager, persistence: 'host_lifetime' }),
    task_id: managed ? ctx.unit + '.process' : ctx.units.timer,
    interval_seconds: plan.seconds,
    receiving_transport: 'periodic',
    profile_id: ctx.identity.principal_id,
    next: managed
      ? 'Use listen status and doctor to verify actual processing. A background process cannot survive host suspension or restart; use listen foreground under the host supervisor for reboot recovery.'
      : 'Use listen status to inspect actual checks and model failures.',
  };
}
// An interval-only reinstall must not move existing native sessions to the
// caller's checkout. An explicit workspace switch still wins.
/** @param {ListenerContext} ctx @param {AutomationFlags} f @returns {Promise<AutomationFlags>} */
async function keepWorkspace(ctx, f) {
  if (
    !ctx.settings ||
    !f.runtime ||
    f.runtime === 'openclaw' ||
    f.workspace ||
    f['isolated-workspace']
  )
    return f;
  const previous = await readJSON(ctx.settings.runner_file);
  if (previous?.mode !== 'native' || previous.result_protocol !== f.runtime) return f;
  return previous.isolated_workspace === true
    ? { ...f, 'isolated-workspace': true }
    : { ...f, workspace: previous.cwd };
}

/**
 * Every check install makes before it writes anything; returns the recipe and the plan.
 * @param {ListenerContext} ctx
 * @param {AutomationFlags} f
 */
async function prepare(ctx, f) {
  const { system, manager } = chooseManager(ctx.env, f);
  const flags = await keepWorkspace(ctx, f);
  const runner = await installRunner(ctx.env, flags);
  const timeout = runnerTimeout(runner);
  const seconds = interval(f.every);
  keepInstallation(ctx.settings, { manager, system });
  await verifyIdentity(ctx);
  if (flags['isolated-workspace'] && runner.mode === 'native') {
    runner.cwd = await isolatedWorkspace(ctx.env, ctx.identity);
    runner.isolated_workspace = true;
  }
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
 * @param {AutomationFlags} f
 */
export const install = (ctx, f) =>
  locked(ctx.at('lock.json'), async () => {
    const { runner, plan } = await prepare(ctx, f);
    if (plan.manager === 'systemd') await mkdir(plan.directory, { recursive: true });
    await writeState(ctx.at('runner.json'), { ...runner, timeout_seconds: plan.timeout });
    await writeLauncher(ctx);
    return activate(ctx, plan);
  });

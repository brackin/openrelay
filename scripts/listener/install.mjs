// @ts-check
// listen install, under lock.json. Validate the flags, runner, existing installation and
// authenticated identity before changing Linux user lingering. Then write the unit directory (systemd), the
// recipe (runner.json) and the PATH launcher (bin/openrelay); then either stops the old
// supervisor, saves the settings and starts a new one, or writes the units, saves the settings
// and starts the units.
import { writeFile, mkdir, chmod } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { writeState, pause } from '../shared/private-state.mjs';
import { systemdAvailable, startProcess, stopProcess } from './process.mjs';
import { interval, locked, verifyIdentity, readJSON } from './context.mjs';
import { checkRunnerFlags, installRunner, runnerTimeout, isolatedWorkspace } from './recipes.mjs';
import { unitDirectory, writeUnits, startUnits, userLinger, enableUserLinger } from './units.mjs';
import { shellQuote } from '../shared/executables.mjs';

/** @import {AutomationFlags, ListenerContext, ListenerSettings} from './context.mjs' */
/**
 * What install writes.
 * @typedef {{ manager: 'systemd' | 'process', system: boolean, seconds: number, timeout: number, directory: string, mode: ListenerSettings['delivery_mode'], lingerMissing?: boolean }} InstallPlan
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
  return { requested: requestedManager(f), system: Boolean(f.system), seconds: interval(f.every) };
}
/** @param {NodeJS.ProcessEnv} env */
async function waitForUserSystemd(env) {
  for (let i = 0; i < 20; i++) {
    if (systemdAvailable(false, env)) return true;
    await pause(150);
  }
  return false;
}
/**
 * Enables Linux user lingering when permitted so user systemd units start at boot and survive logout.
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} available
 */
async function ensureUserLinger(env, available) {
  if (process.platform !== 'linux') return { available, lingerMissing: false };
  if (!available)
    return {
      available: enableUserLinger(env) ? await waitForUserSystemd(env) : false,
      lingerMissing: false,
    };
  return {
    available,
    lingerMissing: userLinger(env) === 'no' && !enableUserLinger(env),
  };
}
/**
 * The requested process manager; auto prefers a usable systemd and enables user lingering on
 * Linux when permitted so user units start at boot and survive logout.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} requested
 * @param {boolean} system
 */
async function chooseManager(env, requested, system) {
  let available = requested !== 'process' && systemdAvailable(system, env);
  let lingerMissing = false;
  if (requested !== 'process' && !system)
    ({ available, lingerMissing } = await ensureUserLinger(env, available));
  /** @type {InstallPlan['manager']} */
  const manager = available ? 'systemd' : 'process';
  if (requested === 'systemd' && !available)
    throw Error(
      'No usable systemd manager. Use --manager process or your runtime native scheduler.',
    );
  if (manager === 'process' && system)
    throw Error('--system requires --manager systemd; omit --system for a background process.');
  return { manager, lingerMissing };
}
/**
 * A reinstall keeps the existing process manager and unit scope.
 * @param {ListenerSettings | null} settings
 * @param {{ requested: string, system: boolean }} options
 */
function keepInstallation(settings, { requested, system }) {
  if (!settings) return requested;
  const manager = settings.manager || 'systemd';
  if (requested !== 'auto' && manager !== requested)
    throw Error('Remove the existing listener before changing its process manager.');
  if (settings.system !== system)
    throw new Error('Remove the existing listener before changing between user and system units.');
  return manager;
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
      : plan.lingerMissing
        ? `Use listen status to inspect actual checks and model failures. Enable user lingering (sudo loginctl enable-linger ${userInfo().username}) so the listener survives logout and reboot.`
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
 * Check the requested installation before setting up the workspace and host manager.
 * @param {ListenerContext} ctx
 * @param {AutomationFlags} f
 */
async function prepare(ctx, f) {
  const options = validateInstallFlags(f);
  const { system, seconds } = options;
  const requested = keepInstallation(ctx.settings, options);
  const flags = await keepWorkspace(ctx, f);
  const runner = await installRunner(ctx.env, flags);
  const timeout = runnerTimeout(runner);
  await verifyIdentity(ctx);
  if (flags['isolated-workspace'] && runner.mode === 'native') {
    runner.cwd = await isolatedWorkspace(ctx.env, ctx.identity);
    runner.isolated_workspace = true;
  }
  const { manager, lingerMissing } = await chooseManager(ctx.env, requested, system);
  /** @type {InstallPlan} */
  const plan = {
    manager,
    system,
    seconds,
    timeout,
    directory: unitDirectory(ctx.env, system),
    mode: runner.mode === 'native' ? 'native' : 'independent',
    ...(lingerMissing ? { lingerMissing } : {}),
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

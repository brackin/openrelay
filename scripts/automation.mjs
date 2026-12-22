// @ts-check
// Local automation belongs to the agent host; no central scheduler or model account is needed.
// The listen and schedule commands: this module parses the options, loads the private profile,
// builds the listener context once (listener-context.mjs lists the listener modules) and
// dispatches the action.
import { loadProfile, createContext } from './listener-context.mjs';
import { schedule } from './listener-outbox.mjs';
import { install } from './listener-install.mjs';
import { status, control, remove, restartRunning } from './listener-status.mjs';
import { foreground, watch } from './listener-watch.mjs';
import { advertisedCliVersion } from './client-transport.mjs';
import { scheduleUpdate } from './client-auto-update.mjs';
import { check } from './listener-check.mjs';

export { interval } from './listener-context.mjs';
export { runtimeRecipe } from './listener-recipes.mjs';

// Parse without reading profiles or changing receiving, so callers can validate
// an installation request before writing skill files.
/**
 * @param {string[]} args
 * @returns {import('./listener-context.mjs').AutomationFlags}
 */
export function parseAutomationFlags(args) {
  /** @type {ReturnType<typeof parseAutomationFlags>} */
  const result = { positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--system') result.system = true;
    else if (
      [
        '--every',
        '--runner-file',
        '--at',
        '--runtime',
        '--workspace',
        '--thread',
        '--session-socket',
        '--manager',
      ].includes(key)
    ) {
      if (!args[i + 1] || args[i + 1].startsWith('--'))
        throw new Error('Missing ' + key + ' value.');
      result[key.slice(2)] = args[++i];
    } else if (key.startsWith('--')) throw new Error('Unknown option ' + key);
    else result.positionals.push(key);
  }
  return result;
}
const listenUsage =
  'Use listen install --runtime codex|claude [--workspace DIRECTORY] [--every 30m] [--manager auto|systemd|process] [--system], --runner-file FILE for other runtimes, status, run, foreground, or remove.';

/**
 * The listen and schedule commands.
 * @param {'listen' | 'schedule'} command
 * @param {string[]} args
 * @param {{ cli: string, env?: NodeJS.ProcessEnv, nativeEngine?: import('./native-runtime.mjs').NativeRuntime | null }} options `cli` is the client the listener runs.
 * @returns {Promise<any>} The command's JSON result.
 */
export async function automation(command, args, { cli, env = process.env, nativeEngine }) {
  // The profile is checked before the options, and the state directory is created (except for
  // listen status) before the installed settings are read.
  const { profile, identity } = await loadProfile(env);
  const f = parseAutomationFlags(args),
    action = f.positionals.shift();
  const ctx = await createContext(
    { cli, env, nativeEngine, profile, identity },
    command !== 'listen' || action !== 'status',
  );
  if (command === 'schedule') return schedule(ctx, action, f);
  if (command !== 'listen') throw new Error('Unknown automation command.');
  /** @type {Record<string, () => Promise<any>>} */
  const actions = {
    status: () => status(ctx),
    start: () => control(ctx, 'start'),
    stop: () => control(ctx, 'stop'),
    restart: () => control(ctx, 'restart'),
    remove: () => remove(ctx),
    install: () => install(ctx, f),
    supervise: () => foreground(ctx),
    foreground: () => foreground(ctx),
    // Each check the watch runs is a fresh listen run that reads the profile and settings again.
    watch: () =>
      watch(ctx, (engine) => automation('listen', ['run'], { cli, env, nativeEngine: engine })),
    run: async () => {
      const result = await check(ctx);
      if ('success' in result && result.success && result.principal_id === identity.principal_id)
        scheduleUpdate(cli, advertisedCliVersion(), identity);
      return result;
    },
  };
  if (!Object.hasOwn(actions, action ?? '')) throw new Error(listenUsage);
  return actions[/** @type {string} */ (action)]();
}
/**
 * Restarts the selected profile's listener if it is running, after the CLI's files changed.
 * @param {{ cli: string, env?: NodeJS.ProcessEnv }} options `cli` is the client the listener runs.
 */
export async function restartListener({ cli, env = process.env }) {
  if (!env.OPENRELAY_CONFIG) return { installed: false, restarted: false };
  const { profile, identity } = await loadProfile(env);
  return restartRunning(
    await createContext({ cli, env, nativeEngine: undefined, profile, identity }, false),
  );
}

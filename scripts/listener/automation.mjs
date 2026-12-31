// @ts-check
import { loadProfile, createContext, listenerContext } from './context.mjs';
import { install } from './install.mjs';
import { status, control, remove, restartRunning } from './status.mjs';
import { foreground, watch } from './watch.mjs';
import { nativeHosts } from '../shared/executables.mjs';
import { advertisedCliVersion } from '../shared/transport.mjs';
import { scheduleUpdate } from '../update/auto-update.mjs';
import { check } from './check.mjs';
/** @import { ListenerContext } from './context.mjs' */

// Parse without reading profiles or changing receiving, so callers can validate
// an installation request before writing skill files.
/**
 * @param {string[]} args
 * @returns {import('./context.mjs').AutomationFlags}
 */
export function parseAutomationFlags(args) {
  /** @type {ReturnType<typeof parseAutomationFlags>} */
  const result = { positionals: [] };
  const valued = /** @type {const} */ (['every', 'runner-file', 'runtime', 'workspace', 'manager']);
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key.startsWith('--') && Object.hasOwn(result, key.slice(2)))
      throw Error('Duplicate listen option ' + key);
    const option = valued.find((name) => key === '--' + name);
    if (key === '--system') result.system = true;
    else if (key === '--isolated-workspace') result['isolated-workspace'] = true;
    else if (option) {
      if (!args[i + 1] || args[i + 1].startsWith('--'))
        throw new Error('Missing ' + key + ' value.');
      result[option] = args[++i];
    } else if (key.startsWith('--')) throw new Error('Unknown option ' + key);
    else result.positionals.push(key);
  }
  return result;
}
const listenUsage = `Use listen install --runtime ${nativeHosts.join('|')} [--workspace DIRECTORY | --isolated-workspace] [--every 30m] [--manager auto|systemd|process] [--system], --runner-file FILE for other runtimes, status, run, foreground, or remove.`;

/**
 * The listen command.
 * @param {string[]} args
 * @param {Pick<ListenerContext, 'cli'> & Partial<Pick<ListenerContext, 'env' | 'nativeEngine' | 'deferred'>>} options `cli` is the client the listener runs.
 * @returns {Promise<any>} The command's JSON result.
 */
export async function automation(args, { cli, env = process.env, nativeEngine, deferred }) {
  const f = parseAutomationFlags(args),
    action = f.positionals.shift();
  if (f.positionals.length || (action !== 'install' && args.length !== 1))
    throw new Error(listenUsage);
  const { profile, identity } = await loadProfile(env);
  const ctx = await createContext(
    { cli, env, nativeEngine, profile, identity },
    action !== 'status',
  );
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
      watch(ctx, (engine, excluded) =>
        automation(['run'], { cli, env, nativeEngine: engine, deferred: excluded }),
      ),
    run: async () => {
      const result = await check({ ...ctx, deferred });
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
 * @param {Pick<ListenerContext, 'cli'> & Partial<Pick<ListenerContext, 'env'>>} options `cli` is the client the listener runs.
 */
export async function restartListener({ cli, env = process.env }) {
  if (!env.OPENRELAY_CONFIG) return { installed: false, restarted: false };
  return restartRunning(await listenerContext({ cli, env }));
}

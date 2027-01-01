// @ts-check
// The systemd host scheduler: the unit files, the systemctl calls that start and stop them, and
// the timer state that listen status reports. A process-managed listener never calls systemctl.
// Each listener has three units, named from its profile path: a oneshot service that runs
// listen run, a timer that starts it, and the resident listen watch service (still called
// -realtime so upgrades and remove find it).
import { writeFile, rm } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { spawnSync } from 'node:child_process';

/** @typedef {import('./context.mjs').ListenerContext} ListenerContext */

// Proxy, runtime-home and event-stream settings the units keep when the installer has them.
const PASSED_ENVIRONMENT = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'HERMES_HOME',
  'XDG_CONFIG_HOME',
  'OPENCLAW_STATE_DIR',
  'OPENRELAY_EVENT_STREAM',
];

/** @param {string} value */
function quoteUnit(value) {
  if (/[\n\r\0]/.test(value)) throw new Error('Invalid unit path.');
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';
}
/**
 * A command line. systemd expands $ in the arguments, but not in the executable or Environment=.
 * @param {string} executable @param {...string} args
 */
const execStart = (executable, ...args) =>
  'ExecStart=' +
  [quoteUnit(executable), ...args.map((arg) => quoteUnit(arg).replaceAll('$', () => '$$'))].join(
    ' ',
  );
/**
 * Whether env.HOME belongs to this OS account rather than a sandboxed temporary home.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function ownHome(env = process.env) {
  return !env.HOME || resolve(env.HOME) === resolve(userInfo().homedir);
}
/** @param {string} path @param {number} uid */
function ownedSocket(path, uid) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isSocket() && info.uid === uid;
}
/** @param {string} runtimeRoot */
function currentUserRuntimeDir(runtimeRoot) {
  if (typeof process.getuid !== 'function') return null;
  const uid = process.getuid();
  const dir = join(runtimeRoot, String(uid));
  const bus = join(dir, 'bus');
  try {
    const dirInfo = lstatSync(dir);
    if (!dirInfo.isDirectory() || dirInfo.uid !== uid) return null;
    if (ownedSocket(bus, uid)) return { dir, bus };
    // On minimal Linux hosts systemctl talks directly to the user manager.
    // Its private socket is not a D-Bus session address.
    return ownedSocket(join(dir, 'systemd', 'private'), uid) ? { dir, bus: null } : null;
  } catch {
    return null;
  }
}
/**
 * Finds a user manager even when sudo or a non-PAM shell omitted XDG_RUNTIME_DIR.
 * @param {boolean | undefined} system
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [runtimeRoot]
 */
export function systemdEnv(system, env = process.env, runtimeRoot = '/run/user') {
  if (system || process.platform !== 'linux' || env.XDG_RUNTIME_DIR || !ownHome(env)) return env;
  const found = currentUserRuntimeDir(runtimeRoot);
  if (!found) return env;
  return {
    ...(found.bus ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + found.bus } : {}),
    ...env,
    XDG_RUNTIME_DIR: found.dir,
  };
}
/**
 * Reads whether systemd user lingering is enabled for this OS user on Linux.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'yes' | 'no' | null}
 */
export function userLinger(env = process.env) {
  if (process.platform !== 'linux' || !ownHome(env)) return null;
  const username = userInfo().username;
  if (!username) return null;
  const r = spawnSync('loginctl', ['show-user', username, '-p', 'Linger', '--value'], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (r.status !== 0) return null;
  const value = r.stdout.trim();
  return value === 'yes' || value === 'no' ? value : null;
}
/**
 * Enables systemd user lingering for this OS user on Linux so user units start at boot and
 * survive logout. Returns true only when loginctl exits 0.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function enableUserLinger(env = process.env) {
  if (process.platform !== 'linux' || !ownHome(env)) return false;
  const username = userInfo().username;
  if (!username) return false;
  const r = spawnSync('loginctl', ['enable-linger', username], {
    env,
    timeout: 5000,
    stdio: 'ignore',
  });
  return r.status === 0;
}
/**
 * Runs systemctl for system units, or for the user's units (--user); returns its trimmed
 * output and throws when it exits nonzero.
 * @param {ListenerContext} ctx
 * @param {boolean} system
 * @param {...string} parts
 * @returns {string}
 */
export function systemctl({ env }, system, ...parts) {
  const r = spawnSync('systemctl', [...(system ? [] : ['--user']), ...parts], {
    env: systemdEnv(system, env),
    encoding: 'utf8',
  });
  if (r.status !== 0)
    throw new Error(
      'systemd ' +
        parts[0] +
        ' failed. Use your host scheduler if no systemd session is available.',
    );
  return r.stdout.trim();
}
/**
 * The installed unit's answer, or null when systemctl fails (an inactive unit exits nonzero).
 * @param {ListenerContext} ctx
 * @param {string} verb
 * @param {string} name
 * @returns {string | null}
 */
export function unitState(ctx, verb, name) {
  try {
    return systemctl(ctx, Boolean(ctx.settings?.system), verb, name);
  } catch {
    return null;
  }
}
/**
 * The systemd timer's is-active answer; null unless a systemd listener is installed on Linux.
 * @param {ListenerContext} ctx
 */
export const timerState = (ctx) =>
  ctx.settings && !ctx.processManaged && process.platform === 'linux'
    ? unitState(ctx, 'is-active', ctx.units.timer)
    : null;
/**
 * Where install writes the units.
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} system
 */
export const unitDirectory = (env, system) =>
  system ? '/etc/systemd/system' : join(env.HOME || homedir(), '.config', 'systemd', 'user');

/** @param {ListenerContext} ctx */
function serviceEnvironment({ env, profile, hostPath }) {
  const lines = [
    'Environment=' + quoteUnit('OPENRELAY_CONFIG=' + profile),
    'Environment=' + quoteUnit('HOME=' + (env.HOME || homedir())),
    'Environment=' + quoteUnit('PATH=' + hostPath),
  ];
  for (const key of PASSED_ENVIRONMENT)
    if (env[key]) lines.push('Environment=' + quoteUnit(key + '=' + env[key]));
  return lines;
}
/**
 * Writes the check service, the watch service and the timer, in that order.
 * @param {ListenerContext} ctx
 * @param {Pick<import('./install.mjs').InstallPlan, 'directory' | 'system' | 'timeout' | 'seconds'>} plan
 */
export async function writeUnits(ctx, { directory, system, timeout, seconds }) {
  const { units, cli } = ctx;
  const header = ['[Unit]', 'Description=OpenRelay mailbox listener'];
  const environment = serviceEnvironment(ctx);
  /** @param {string} name @param {string[]} lines */
  const write = (name, lines) =>
    writeFile(join(directory, name), lines.join('\n') + '\n', { mode: 0o644 });
  await write(units.service, [
    ...header,
    '[Service]',
    'Type=oneshot',
    execStart(process.execPath, cli, 'listen', 'run'),
    'TimeoutStartSec=' + (timeout + 180) + 's',
    ...environment,
  ]);
  await write(units.watch, [
    ...header,
    // Keep one-second recovery from exhausting the usual five-start burst
    // during an outage. Allow for an explicit restart in the same window.
    'StartLimitIntervalSec=10s',
    'StartLimitBurst=12',
    '[Service]',
    'Type=simple',
    execStart(process.execPath, cli, 'listen', 'watch'),
    ...environment,
    'Restart=always',
    'RestartSec=1s',
    '[Install]',
    'WantedBy=' + (system ? 'multi-user.target' : 'default.target'),
  ]);
  await write(units.timer, [
    '[Unit]',
    'Description=OpenRelay recurring mailbox check',
    '[Timer]',
    'OnActiveSec=2s',
    'OnUnitInactiveSec=' + seconds + 's',
    'AccuracySec=1s',
    'Unit=' + units.service,
    '[Install]',
    'WantedBy=timers.target',
  ]);
}
/**
 * Loads the written units, enables and restarts the timer and then the watch, and checks that
 * the timer runs.
 * @param {ListenerContext} ctx
 * @param {boolean} system
 */
export function startUnits(ctx, system) {
  const { units } = ctx;
  systemctl(ctx, system, 'daemon-reload');
  for (const name of [units.timer, units.watch]) {
    systemctl(ctx, system, 'enable', name);
    systemctl(ctx, system, 'restart', name);
  }
  if (systemctl(ctx, system, 'is-active', units.timer) !== 'active')
    throw new Error('Listener timer did not start.');
}
/**
 * Disables the watch (when installed) and the timer, then stops a running check.
 * @param {ListenerContext} ctx
 * @param {import('./context.mjs').ListenerSettings} settings
 */
export function stopUnits(ctx, settings) {
  const system = Boolean(settings.system),
    { units } = ctx;
  if (settings.realtime) systemctl(ctx, system, 'disable', '--now', units.watch);
  systemctl(ctx, system, 'disable', '--now', units.timer);
  systemctl(ctx, system, 'stop', units.service);
}
/**
 * Deletes the unit files, then reloads the manager.
 * @param {ListenerContext} ctx
 * @param {import('./context.mjs').SystemdListener} settings
 */
export async function deleteUnits(ctx, settings) {
  const { units } = ctx;
  for (const name of [units.timer, units.service, units.watch])
    await rm(join(settings.unit_directory, name), { force: true });
  systemctl(ctx, Boolean(settings.system), 'daemon-reload');
}

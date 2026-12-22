// @ts-check
// The systemd host scheduler: the unit files, the systemctl calls that start and stop them, and
// the timer state that listen status and schedule list report. A process-managed listener never
// calls systemctl. Each listener has three units, named from its profile path: a oneshot
// service that runs listen run, a timer that starts it, and the resident listen watch service
// (still called -realtime so upgrades and remove find it).
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { processStatus } from './listener-process.mjs';

/** @typedef {import('./listener-context.mjs').ListenerContext} ListenerContext */

// Proxy, runtime-home and direct-delivery settings the units keep when the installer has them.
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
  'OPENRELAY_DIRECT_URL',
  'OPENRELAY_DIRECT_PORT',
  'OPENRELAY_DIRECT_BIND',
  'OPENRELAY_TUNNEL',
  'OPENRELAY_CLOUDFLARED',
];

/** @param {string} value */
export function quoteUnit(value) {
  if (/[\n\r\0]/.test(value)) throw new Error('Invalid unit path.');
  return (
    '"' +
    value
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('%', '%%')
      .replaceAll('$', '$$') +
    '"'
  );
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
    env,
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
 * Whether scheduled messages are dispatched automatically: the supervisor or the timer runs.
 * @param {ListenerContext} ctx
 */
export const dispatchActive = async (ctx) =>
  ctx.processManaged ? (await processStatus(ctx.root)).active : timerState(ctx) === 'active';
/**
 * Where install writes the units.
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} system
 */
export const unitDirectory = (env, system) =>
  system ? '/etc/systemd/system' : join(env.HOME || homedir(), '.config', 'systemd', 'user');

/**
 * The oneshot service the timer starts: one listen run check.
 * @param {ListenerContext} ctx
 * @param {number} timeout The runner's timeout in seconds.
 */
function checkService({ cli, env, profile, hostPath }, timeout) {
  const lines = [
    '[Unit]',
    'Description=OpenRelay mailbox and scheduled messages',
    '[Service]',
    'Type=oneshot',
    'ExecStart=' + [process.execPath, cli, 'listen', 'run'].map(quoteUnit).join(' '),
    'TimeoutStartSec=' + (timeout + 180) + 's',
    'Environment=' + quoteUnit('OPENRELAY_CONFIG=' + profile),
    'Environment=' + quoteUnit('HOME=' + (env.HOME || homedir())),
    'Environment=' + quoteUnit('PATH=' + hostPath),
  ];
  for (const key of PASSED_ENVIRONMENT)
    if (env[key]) lines.push('Environment=' + quoteUnit(key + '=' + env[key]));
  return lines;
}
/**
 * The resident listen watch service, derived from the check service.
 * @param {string} cli
 * @param {string[]} service
 * @param {boolean} system
 */
function watchService(cli, service, system) {
  const lines = service
    .map((line) =>
      line === 'Type=oneshot'
        ? 'Type=simple'
        : line.startsWith('ExecStart=')
          ? 'ExecStart=' + [process.execPath, cli, 'listen', 'watch'].map(quoteUnit).join(' ')
          : line,
    )
    .filter((line) => !line.startsWith('TimeoutStartSec='));
  lines.push(
    'Restart=always',
    'RestartSec=10s',
    '[Install]',
    'WantedBy=' + (system ? 'multi-user.target' : 'default.target'),
  );
  return lines;
}
/**
 * Writes the check service, the watch service and the timer, in that order.
 * @param {ListenerContext} ctx
 * @param {{ directory: string, system: boolean, timeout: number, seconds: number }} plan
 */
export async function writeUnits(ctx, { directory, system, timeout, seconds }) {
  const { units } = ctx,
    service = checkService(ctx, timeout);
  await writeFile(join(directory, units.service), service.join('\n') + '\n', { mode: 0o644 });
  await writeFile(
    join(directory, units.watch),
    watchService(ctx.cli, service, system).join('\n') + '\n',
    { mode: 0o644 },
  );
  await writeFile(
    join(directory, units.timer),
    '[Unit]\nDescription=OpenRelay recurring mailbox check\n[Timer]\nOnActiveSec=2s\nOnUnitInactiveSec=' +
      seconds +
      's\nAccuracySec=1s\nUnit=' +
      units.service +
      '\n[Install]\nWantedBy=timers.target\n',
    { mode: 0o644 },
  );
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
 * @param {import('./listener-context.mjs').ListenerSettings} settings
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
 * @param {import('./listener-context.mjs').SystemdListener} settings
 */
export async function deleteUnits(ctx, settings) {
  const { units } = ctx;
  for (const name of [units.timer, units.service, units.watch])
    await rm(join(settings.unit_directory, name), { force: true });
  systemctl(ctx, Boolean(settings.system), 'daemon-reload');
}

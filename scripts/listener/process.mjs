// @ts-check
// Host-local supervision without a service manager, and the private control sockets. One
// supervisor keeps `listen watch` alive and runs the periodic `listen run`, mirroring the
// systemd timer and -realtime unit; the watch serves forwarded checks. No network listener.
import { createServer, connect } from 'node:net';
import { rm, chmod, open, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ownHome, systemdEnv } from './units.mjs';
import { profileEnvironment } from '../shared/private-profile.mjs';
import {
  readState,
  writeState,
  privateDirectory,
  pause,
  takeLock,
} from '../shared/private-state.mjs';
/** @param {string} root */
const stateFile = (root) => join(root, 'process.json');
const socketDirectory = join(tmpdir(), 'openrelay-' + (process.getuid?.() ?? 'user'));
/** @param {string} root @param {number} length */
const digest = (root, length) => createHash('sha256').update(root).digest('hex').slice(0, length);
/** @param {string} root */
const runtimeSocket = (root) => join(socketDirectory, 'runtime-' + digest(root, 24) + '.sock');
const forwarded = { forwarded: true, awaiting_processing: true };
/** @param {boolean|undefined} system */
export function systemdAvailable(system, env = process.env) {
  if (process.platform !== 'linux') return false;
  // A reachable manager still loads units from its own OS user's home, not a
  // sandbox's temporary HOME. Those hosts need the private process manager.
  if (!system && !ownHome(env)) return false;
  const r = spawnSync('systemctl', [...(system ? [] : ['--user']), 'show-environment'], {
    env: systemdEnv(system, env),
    timeout: 5000,
    stdio: 'ignore',
  });
  return r.status === 0;
}
/**
 * @typedef {{ active: false, watch_active: false } | { active: true, stopping: boolean, pid: number, watch_active: boolean, worker_pid: number | null, tick_active: boolean, started_at: string }} SupervisorStatus
 */
/**
 * Send one request line; resolve the JSON reply, null when nobody answers, or `late` on timeout.
 * @param {string} path
 * @param {string} line
 * @param {{ timeout: number, late: any }} wait How long to wait, and the answer when that passes.
 * @returns {Promise<any>}
 */
function ask(path, line, { timeout, late }) {
  return new Promise((resolve) => {
    let data = '',
      done = false;
    const client = connect(path);
    /** @param {unknown} value */
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(late), timeout);
    client.on('error', () => finish(null));
    client.on('connect', () => client.end(line + '\n'));
    client.on('data', (chunk) => {
      data += chunk;
      if (data.length > 8192) return finish(null);
      if (data.includes('\n'))
        try {
          finish(JSON.parse(data));
        } catch {
          finish(null);
        }
    });
    client.on('end', () => finish(null));
  });
}
/**
 * Answer one request line per connection on a private 0600 socket owned by this user.
 * @param {string} path
 * @param {{ purpose: string, limit: number }} socket What the socket is for, as errors name it,
 *   and the request bytes accepted before a connection is dropped.
 * @param {(line: string) => string | null} answer The reply line, or null to drop the connection.
 * @returns {Promise<() => Promise<void>>} Closes the server and removes its socket.
 */
async function serve(path, { purpose, limit }, answer) {
  await privateDirectory(dirname(path), purpose);
  try {
    const info = await lstat(path);
    if (!info.isSocket() || (typeof process.getuid === 'function' && info.uid !== process.getuid()))
      throw Error('Unexpected ' + purpose.toLowerCase() + '; inspect it before restarting.');
    await rm(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const server = createServer((client) => {
    client.on('error', () => {});
    client.setTimeout(3000, () => client.destroy());
    let raw = '';
    client.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) return client.destroy();
      if (!raw.includes('\n')) return;
      const reply = answer(raw);
      if (reply === null) client.destroy();
      else client.end(reply + '\n');
    });
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(path, () => ok(undefined));
  });
  // An independent watch can continue without its socket on unsupported
  // hosts. Do not leave a bound server behind if setup failed after listen.
  await chmod(path, 0o600).catch((error) => {
    server.close();
    throw error;
  });
  return async () => {
    await new Promise((r) => server.close(r));
    await rm(path, { force: true });
  };
}
// A native watch owns its sessions and handles the whole check. An independent
// watch only continues a managed page after the timer's own check has finished.
/** @typedef {'check' | 'more'} CheckRequest */
/** @type {(root: string, request?: CheckRequest) => Promise<import('./check.mjs').ForwardedCheck | null>} */
export const forwardCheck = (root, request = 'check') =>
  ask(runtimeSocket(root), request, { timeout: 2000, late: forwarded });
/** @type {(root: string, requestCheck: () => void, request?: CheckRequest) => Promise<() => Promise<void>>} */
export const serveChecks = (root, requestCheck, request = 'check') =>
  serve(runtimeSocket(root), { purpose: 'Runtime socket', limit: 32 }, (line) => {
    if (line !== request + '\n') return null;
    requestCheck();
    return JSON.stringify(forwarded);
  });
/** @type {(root: string, action: 'status' | 'stop') => Promise<any>} */
async function control(root, action) {
  const saved = await readState(stateFile(root));
  return saved
    ? ask(saved.socket, JSON.stringify({ action, nonce: saved.nonce }), {
        timeout: 1500,
        late: null,
      })
    : null;
}
/**
 * @param {string} root
 * @returns {Promise<SupervisorStatus>}
 */
export async function processStatus(root) {
  const value = await control(root, 'status');
  return value || { active: false, watch_active: false };
}
/** @param {string} root */
export async function stopProcess(root) {
  const value = await control(root, 'stop');
  for (let i = 0; i < 80; i++) {
    // The socket can be missing during startup, shutdown or a control failure.
    // Confirm the supervisor released its own lock before removing its settings.
    if (!value || !(await processStatus(root)).active) {
      const release = await takeLock(join(root, 'supervisor-lock.json'));
      if (release) return release();
      if (!value) throw Error('Could not reach the active listener supervisor. Retry stop.');
    }
    await pause(100);
  }
  throw Error('Listener supervisor is still stopping; retry remove.');
}
/**
 * @param {import('./context.mjs').ListenerContext} ctx
 * @returns {Promise<SupervisorStatus>}
 */
export async function startProcess({ root, profile, cli, hostEnv }) {
  const existing = await processStatus(root);
  if (existing.active && !existing.stopping) return existing;
  if (existing.active) throw Error('Listener supervisor is still stopping; retry start.');
  const log = await open(join(root, 'process.log'), 'a', 0o600);
  await log.chmod(0o600);
  let child;
  try {
    child = spawn(process.execPath, [cli, 'listen', 'supervise'], {
      env: profileEnvironment(profile, hostEnv),
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    await log.close();
  }
  for (let i = 0; i < 80; i++) {
    const value = await processStatus(root);
    if (value.active) return value;
    if (child.exitCode !== null || child.signalCode) break;
    await pause(100);
  }
  throw Error(
    'Background supervisor did not start. Run listen foreground in a persistent terminal, or inspect its private process.log.',
  );
}

/** @typedef {Map<string, import('node:child_process').ChildProcess>} Workers */
/** A closed terminal (SIGHUP) stops the workers too; they run in their own process groups. */
const STOP_SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP']);

// A detached runner no longer receives its parent's terminal or supervisor
// signals. Forward them, then restore the default exit for a standalone run.
/** @param {(signal:NodeJS.Signals)=>void} stop */
export function forwardWorkerStops(stop) {
  if (process.platform === 'win32') return () => {};
  /** @type {NodeJS.Signals|undefined} */
  let exitSignal;
  const remove = STOP_SIGNALS.map((signal) => {
    const standalone = process.listenerCount(signal) === 0;
    const forward = () => {
      if (standalone) exitSignal = signal;
      stop(signal);
    };
    process.on(signal, forward);
    return () => process.off(signal, forward);
  });
  return () => {
    for (const off of remove) off();
    if (exitSignal && process.listenerCount(exitSignal) === 0)
      process.kill(process.pid, exitSignal);
  };
}

/** Only for processes started in their own group on POSIX.
 * @param {import('node:child_process').ChildProcess} child @param {NodeJS.Signals} signal */
export function signalWorker(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
/** @param {Workers} children @param {NodeJS.Signals} signal */
function terminate(children, signal) {
  for (const child of children.values()) signalWorker(child, signal);
}

/** @param {Workers} children @param {Parameters<typeof supervise>[0]} options @param {AbortSignal} signal */
function runWorkers(children, { cli, profile, env, everySeconds }, signal) {
  /** @param {'watch'|'run'} action @param {number} delay */
  async function repeat(action, delay) {
    // Watch immediately. Periodic checks wait one full period, including after a restart.
    if (action === 'run') await pause(delay, signal);
    while (!signal.aborted) {
      const child = spawn(process.execPath, [cli, 'listen', action], {
        env: { ...env, OPENRELAY_CONFIG: profile },
        stdio: 'ignore',
        detached: process.platform !== 'win32',
      });
      children.set(action, child);
      // A spawn failure also emits close. Only closed children leave the shutdown list.
      child.once('error', () => {});
      await new Promise((resolve) => {
        const done = () => resolve(undefined);
        signal.addEventListener('abort', done, { once: true });
        child.once('close', () => {
          signal.removeEventListener('abort', done);
          children.delete(action);
          done();
        });
      });
      await pause(delay, signal);
    }
  }
  return Promise.all([repeat('watch', 1000), repeat('run', everySeconds * 1000)]);
}

/** @param {Pick<import('./context.mjs').ListenerContext, 'root' | 'profile' | 'cli' | 'env'> & { everySeconds: number }} options */
export async function supervise(options) {
  const { root } = options;
  if ((await processStatus(root)).active) throw Error('A supervisor already owns this profile.');
  const nonce = randomBytes(32).toString('hex'),
    expected = Buffer.from(nonce),
    stopping = new AbortController(),
    started = new Date().toISOString();
  const socket = join(socketDirectory, digest(root, 32) + '.sock');
  /** @type {Workers} */
  const children = new Map();
  /** @type {() => SupervisorStatus} */
  const status = () => {
    const watch = children.get('watch');
    return {
      active: true,
      stopping: stopping.signal.aborted,
      pid: process.pid,
      watch_active: !!watch && watch.exitCode === null && watch.signalCode === null,
      worker_pid: watch?.pid || null,
      tick_active: children.has('run'),
      started_at: started,
    };
  };
  const stop = () => stopping.abort();
  const closeControl = await serve(socket, { purpose: 'Supervisor socket', limit: 1024 }, (raw) => {
    let request;
    try {
      request = JSON.parse(raw);
    } catch {
      return null;
    }
    const candidate = Buffer.from(typeof request?.nonce === 'string' ? request.nonce : '');
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return null;
    if (request.action === 'status') return JSON.stringify(status());
    if (request.action !== 'stop') return null;
    setImmediate(stop);
    return '{"stopping":true}';
  });
  try {
    await writeState(stateFile(root), { socket, nonce, pid: process.pid });
    for (const signal of STOP_SIGNALS) process.once(signal, stop);
    await runWorkers(children, options, stopping.signal);
  } finally {
    stop();
    for (const signal of STOP_SIGNALS) process.removeListener(signal, stop);
    terminate(children, 'SIGTERM');
    for (let i = 0; i < 30 && children.size; i++) await pause(100);
    terminate(children, 'SIGKILL');
    await closeControl();
    await rm(stateFile(root), { force: true });
  }
  return { stopped: true };
}

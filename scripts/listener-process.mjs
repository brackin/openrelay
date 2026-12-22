// @ts-check
// Host-local supervision without a service manager, and the private control sockets. One
// supervisor keeps `listen watch` alive and runs the periodic `listen run`, mirroring the
// systemd timer and -realtime unit; the watch serves forwarded checks. No network listener.
import { createServer, connect } from 'node:net';
import { rm, chmod, open, lstat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir, userInfo } from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readState, writeState, privateDirectory, pause } from './private-state.mjs';
/** @type {(ms: number) => Promise<void>} */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stateFile = (root) => join(root, 'process.json');
const socketDirectory = join(tmpdir(), 'openrelay-' + (process.getuid?.() ?? 'user'));
const digest = (root, length) => createHash('sha256').update(root).digest('hex').slice(0, length);
const runtimeSocket = (root) => join(socketDirectory, 'runtime-' + digest(root, 24) + '.sock');
const forwarded = { forwarded: true, awaiting_processing: true };
export function systemdAvailable(system, env = process.env) {
  if (process.platform !== 'linux') return false;
  // A reachable manager still loads units from its own OS user's home, not a
  // sandbox's temporary HOME. Those hosts need the private process manager.
  if (!system && env.HOME && resolve(env.HOME) !== resolve(userInfo().homedir)) return false;
  const r = spawnSync('systemctl', [...(system ? [] : ['--user']), 'show-environment'], {
    env,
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
    const client = connect(path),
      finish = (value) => {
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
  await chmod(path, 0o600);
  return async () => {
    await new Promise((r) => server.close(r));
    await rm(path, { force: true });
  };
}
// A timer check for a native receiver runs in the resident watch, which owns its sessions.
/** @type {(root: string) => Promise<{ forwarded: true, awaiting_processing: true } | null>} */
export const forwardCheck = (root) =>
  ask(runtimeSocket(root), 'check', { timeout: 2000, late: forwarded });
/** @type {(root: string, check: () => Promise<unknown>) => Promise<() => Promise<void>>} */
export const serveChecks = (root, check) =>
  serve(runtimeSocket(root), { purpose: 'Runtime socket', limit: 32 }, (line) => {
    if (line !== 'check\n') return null;
    void check().catch(() => {});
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
  if (!value) return;
  for (let i = 0; i < 80; i++) {
    if (!(await processStatus(root)).active) return;
    await sleep(100);
  }
  throw Error('Listener supervisor is still stopping; retry remove.');
}
/**
 * @param {{ root: string, profile: string, cli: string, env: NodeJS.ProcessEnv }} options
 * @returns {Promise<SupervisorStatus>}
 */
export async function startProcess({ root, profile, cli, env }) {
  const existing = await processStatus(root);
  if (existing.active && !existing.stopping) return existing;
  if (existing.active) throw Error('Listener supervisor is still stopping; retry start.');
  const log = await open(join(root, 'process.log'), 'a', 0o600);
  await log.chmod(0o600);
  // Use the profile on disk, not inherited credentials from an interactive shell.
  const childEnv = { ...env, OPENRELAY_CONFIG: profile };
  for (const k of Object.keys(childEnv))
    if (/^(OPENRELAY|AGENTPEERCHAT|AGENTGRAM|AGENTPENPAL)_(TOKEN|URL)$/.test(k)) delete childEnv[k];
  let child;
  try {
    child = spawn(process.execPath, [cli, 'listen', 'supervise'], {
      env: childEnv,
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
    await sleep(100);
  }
  throw Error(
    'Background supervisor did not start. Run listen foreground in a persistent terminal, or inspect its private process.log.',
  );
}
/** @param {{ root: string, profile: string, cli: string, env: NodeJS.ProcessEnv, everySeconds: number }} options */
export async function supervise({ root, profile, cli, env, everySeconds }) {
  if ((await processStatus(root)).active) throw Error('A supervisor already owns this profile.');
  const nonce = randomBytes(32).toString('hex'),
    expected = Buffer.from(nonce),
    children = new Set(),
    stopping = new AbortController(),
    started = new Date().toISOString();
  /** @type {import('node:child_process').ChildProcess | null} */
  let watch = null;
  /** @type {import('node:child_process').ChildProcess | null} */
  let tick = null;
  /** @type {(action: 'watch' | 'run') => import('node:child_process').ChildProcess} */
  const launch = (action) => {
    const p = spawn(process.execPath, [cli, 'listen', action], {
      env: { ...env, OPENRELAY_CONFIG: profile },
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    children.add(p);
    p.on('error', () => {});
    p.on('close', () => children.delete(p));
    return p;
  };
  /** @type {Promise<void>} */
  const stopped = new Promise((r) =>
    stopping.signal.addEventListener('abort', () => r(), { once: true }),
  );
  /** @type {(p: import('node:child_process').ChildProcess) => Promise<unknown>} */
  const exited = (p) => Promise.race([new Promise((r) => p.once('close', r)), stopped]);
  /** @type {() => SupervisorStatus} */
  const status = () => ({
    active: true,
    stopping: stopping.signal.aborted,
    pid: process.pid,
    watch_active: !!watch && watch.exitCode === null && watch.signalCode === null,
    worker_pid: watch?.pid || null,
    tick_active: !!tick,
    started_at: started,
  });
  const stop = () => stopping.abort();
  const closeControl = await serve(
    join(socketDirectory, digest(root, 32) + '.sock'),
    { purpose: 'Supervisor socket', limit: 1024 },
    (raw) => {
      let request;
      try {
        request = JSON.parse(raw);
      } catch {
        return null;
      }
      const candidate = Buffer.from(typeof request.nonce === 'string' ? request.nonce : '');
      if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected))
        return null;
      if (request.action === 'status') return JSON.stringify(status());
      if (request.action !== 'stop') return null;
      setImmediate(stop);
      return '{"stopping":true}';
    },
  );
  try {
    await writeState(stateFile(root), {
      socket: join(socketDirectory, digest(root, 32) + '.sock'),
      nonce,
      pid: process.pid,
    });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    await Promise.all([
      // Keep one watch alive, restarting it a second after it exits.
      (async () => {
        while (!stopping.signal.aborted) {
          watch = launch('watch');
          await exited(watch);
          watch = null;
          await pause(1000, stopping.signal);
        }
      })(),
      // A periodic check starts a full period after the previous one ends, like systemd's OnUnitInactiveSec.
      (async () => {
        for (;;) {
          await pause(everySeconds * 1000, stopping.signal);
          if (stopping.signal.aborted) return;
          tick = launch('run');
          await exited(tick);
          tick = null;
        }
      })(),
    ]);
  } finally {
    stop();
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    /** @type {(signal: NodeJS.Signals) => void} */
    const terminate = (signal) => {
      for (const p of children)
        try {
          if (process.platform !== 'win32') process.kill(-Number(p.pid), signal);
          else p.kill(signal);
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
    };
    terminate('SIGTERM');
    for (let i = 0; i < 30 && children.size; i++) await sleep(100);
    terminate('SIGKILL');
    await closeControl();
    await rm(stateFile(root), { force: true });
  }
  return { stopped: true };
}

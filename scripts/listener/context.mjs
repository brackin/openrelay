// @ts-check
// The listener context and the primitives every listener part shares.
//
// automation() builds one ListenerContext per listen command: the private profile
// and its identity, the private state directory (<profile>.automation), the installed settings
// (read once, at the start of the command), the systemd unit names and the environments the
// listener's subprocesses run with. See scripts/README.md for the module map.
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve, delimiter } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { forwardWorkerStops, signalWorker } from './process.mjs';
import { instanceApi } from '../shared/transport.mjs';
import { conflictingOverrides, hasCredentials, readProfile } from '../shared/private-profile.mjs';
import { readState, takeLock } from '../shared/private-state.mjs';
import { route } from '../shared/routes.mjs';

/**
 * A receiver recipe (runner.json). Its mode selects how a check drains pending mail: the
 * native runtime answers each message itself, and an independent recipe (no mode) runs one
 * model turn over the pending page.
 * @typedef {import('./native-runtime.mjs').NativeRecipe} NativeRecipe
 * @typedef {{ mode?: undefined, preload_start?: boolean, argv: string[], cwd: string, timeout_seconds: number, input_protocol?: 'openrelay-wake-v1', result_protocol?: 'codex' | 'claude' }} IndependentRecipe
 * @typedef {NativeRecipe | IndependentRecipe} RunnerRecipe
 */
/**
 * Installed listener settings (listener.json). Settings without a manager predate the process
 * manager and are systemd units.
 * @typedef {{ unit_prefix?: 'openrelay', every_seconds: number, runner_file: string, realtime: true, delivery_mode: 'native' | 'independent' }} ListenerCommon
 * @typedef {ListenerCommon & { manager: 'process', system: false }} ProcessListener
 * @typedef {ListenerCommon & { manager?: 'systemd', system: boolean, unit_directory: string }} SystemdListener
 * @typedef {ProcessListener | SystemdListener} ListenerSettings
 */
/**
 * The options of a listen command.
 * @typedef {{ positionals: string[], system?: true, every?: string, 'runner-file'?: string, runtime?: string, workspace?: string, 'isolated-workspace'?: true, manager?: string }} AutomationFlags
 */
/**
 * What a lock reports when a live process already holds it.
 * @typedef {{ skipped: true, reason: 'already_running' }} SkippedCheck
 */
/**
 * One profile's listener, as a command sees it.
 * @typedef {object} ListenerContext
 * @property {string} cli The client the listener runs.
 * @property {NodeJS.ProcessEnv} env The command's environment.
 * @property {import('./native-runtime.mjs').NativeRuntime | null | undefined} nativeEngine The
 *   watch process's resident native runtime, when this check runs inside it.
 * @property {ReadonlySet<string>} [deferred] Interrupted inputs excluded from a fallback scan.
 * @property {string} profile Absolute path of the private profile.
 * @property {import('./native-runtime.mjs').Identity} identity The profile's saved identity.
 * @property {string} root The private state directory.
 * @property {(name: string) => string} at A path inside the state directory.
 * @property {{ settings: string, status: string }} paths listener.json and status.json.
 * @property {ListenerSettings | null} settings The installed listener, if any.
 * @property {boolean} processManaged Whether the private supervisor (not systemd) runs it.
 * @property {string} unit The unit name stem, derived from the profile path.
 * @property {{ timer: string, service: string, watch: string }} units The systemd unit names.
 * @property {string} hostPath PATH for the listener's processes: this client comes first.
 * @property {NodeJS.ProcessEnv} hostEnv The environment with that PATH.
 * @property {ReturnType<typeof instanceApi>} api Calls the instance with the profile's key.
 */

/** @param {string} [value] */
export function interval(value = '30m') {
  const m = /^(\d+)(s|m|h)$/.exec(value),
    seconds = m ? Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > 86400)
    throw new Error('Use an interval from 30s to 24h (default 30m).');
  return seconds;
}
/** The saved state, or null if there is none. @type {(path: string) => Promise<any>} */
export const readJSON = (path) =>
  readState(path, null).catch(() => {
    throw new Error('Invalid automation state: ' + path);
  });
/**
 * Runs `work` while holding a pid lock file, or skips when a live process holds it.
 * @template T
 * @param {string} path
 * @param {() => Promise<T>} work
 * @returns {Promise<T | SkippedCheck>}
 */
export async function locked(path, work) {
  const release = await takeLock(path);
  if (!release) return { skipped: true, reason: 'already_running' };
  try {
    return await work();
  } finally {
    await release();
  }
}
// Descendants that closed their pipes may still be running after the parent
// exits. Keep the primary failure if the final attempt to stop the group fails.
/** @param {import('node:child_process').ChildProcess} child @param {boolean} interrupted */
function stoppedRunnerError(child, interrupted) {
  const reason = interrupted
    ? 'Runtime interrupted. Review pending work before restarting.'
    : 'Runtime timed out.';
  try {
    if (process.platform !== 'win32') signalWorker(child, 'SIGKILL');
  } catch (cause) {
    return new Error(
      reason + ' Worker cleanup failed. Check for running processes before retrying.',
      { cause },
    );
  }
  return new Error(reason);
}

// The runner can exit successfully while a helper still owns stdout. Drain
// buffered bytes first, then stop only its own process group and close the pipes.
// An active runner retains its full configured deadline.
/** @param {import('node:child_process').ChildProcess} child */
export function runnerPipes(child) {
  /** @type {Error | undefined} */
  let failure;
  function forceStop() {
    try {
      signalWorker(child, 'SIGKILL');
    } catch (cause) {
      failure = Error('Worker cleanup failed. Check for running processes before retrying.', {
        cause,
      });
    }
    child.stdin?.destroy();
    child.stdout?.destroy();
  }
  child.once('exit', () => {
    const grace = setTimeout(forceStop, 250);
    child.once('close', () => clearTimeout(grace));
  });
  return { forceStop, failure: () => failure };
}

/** @param {import('node:child_process').ChildProcess} child
 * @param {{timeout:number,signal?:AbortSignal}} options */
function guardRunner(child, options) {
  let timedOut = false;
  const { forceStop, failure } = runnerPipes(child);
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let killTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    signalWorker(child, 'SIGTERM');
    killTimer = setTimeout(forceStop, 5000).unref();
  }, options.timeout).unref();
  let interrupted = false;
  const stopForwarding = forwardWorkerStops((signal) => {
    if (interrupted) return forceStop();
    interrupted = true;
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    signalWorker(child, signal);
    // The local supervisor gives its workers three seconds to stop.
    killTimer = setTimeout(forceStop, 2000).unref();
  });
  options.signal?.addEventListener('abort', forceStop, { once: true });
  return {
    forceStop,
    check() {
      if (options.signal?.aborted) interrupted = true;
      if (interrupted || timedOut) throw stoppedRunnerError(child, interrupted);
      const cleanup = failure();
      if (cleanup) throw cleanup;
    },
    release() {
      options.signal?.removeEventListener('abort', forceStop);
      clearTimeout(timer);
      clearTimeout(killTimer);
      stopForwarding();
    },
  };
}

/**
 * Runs a subprocess with bounded output and a hang bound; resolves its stdout.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeout: number, input?: string, maxBuffer?:number, signal?:AbortSignal }} options
 * @returns {Promise<string>}
 */
export async function processRun(argv, options) {
  options.signal?.throwIfAborted();
  const child = spawn(argv[0], argv.slice(1), {
    cwd: options.cwd,
    detached: process.platform !== 'win32',
    env: options.env,
    // Provider diagnostics can contain credentials. Discard stderr at the source.
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const limit = options.maxBuffer ?? 4 * 1024 * 1024;
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  const guard = guardRunner(child, options);
  // Count raw bytes. Decode only once, since a character can span two writes.
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > limit) guard.forceStop();
    else chunks.push(chunk);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(options.input || '');
  try {
    const [code, signal] = await once(child, 'close').catch(() => {
      throw new Error('Runtime executable unavailable.');
    });
    guard.check();
    if (code !== 0 || bytes > limit) throw new Error('Runtime failed (' + (code ?? signal) + ').');
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    guard.release();
  }
}

/**
 * Reads and checks the private profile named by OPENRELAY_CONFIG.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ profile: string, identity: import('./native-runtime.mjs').Identity }>}
 */
export async function loadProfile(env) {
  if (!env.OPENRELAY_CONFIG)
    throw new Error(
      'Automation requires a saved private profile. Use --profile AGENT_ID or OPENRELAY_CONFIG.',
    );
  const profile = resolve(env.OPENRELAY_CONFIG),
    identity = await readJSON(profile);
  if (!hasCredentials(identity)) throw new Error('Invalid private connection profile.');
  return { profile, identity };
}
// Setup and the CLI use the same listener operations. Reload the profile and settings
// before each change, including a retry after a failed session binding.
/**
 * @param {{cli: string, env: NodeJS.ProcessEnv}} options
 * @param {boolean} [createRoot]
 */
export async function listenerContext({ cli, env }, createRoot = false) {
  return createContext(
    { cli, env, nativeEngine: undefined, ...(await loadProfile(env)) },
    createRoot,
  );
}

/**
 * Builds the command's context. Creates the state directory first unless the command only
 * reads status, then reads the installed settings once.
 * @param {{ cli: string, env: NodeJS.ProcessEnv, nativeEngine: ListenerContext['nativeEngine'], profile: string, identity: ListenerContext['identity'] }} loaded
 * @param {boolean} createRoot
 * @returns {Promise<ListenerContext>}
 */
export async function createContext(loaded, createRoot) {
  const { cli, env, profile } = loaded,
    root = profile + '.automation';
  if (createRoot) await mkdir(root, { recursive: true, mode: 0o700 });
  /** @type {(name: string) => string} */
  const at = (name) => join(root, name);
  const paths = {
    settings: at('listener.json'),
    status: at('status.json'),
  };
  /** @type {ListenerSettings | null} */
  const settings = await readJSON(paths.settings);
  const unit = 'openrelay-' + createHash('sha256').update(profile).digest('hex').slice(0, 16);
  const hostPath = at('bin') + delimiter + dirname(cli) + delimiter + (env.PATH || '');
  return {
    ...loaded,
    root,
    at,
    paths,
    settings,
    processManaged: settings?.manager === 'process',
    unit,
    units: {
      timer: unit + '.timer',
      service: unit + '.service',
      watch: unit + '-realtime.service',
    },
    hostPath,
    hostEnv: { ...env, PATH: hostPath },
    api: instanceApi(loaded.identity),
  };
}

/**
 * Reject conflicting instance or key overrides before a subprocess or in-process probe.
 * @param {ListenerContext} ctx
 */
function checkOverrides({ env, identity }) {
  if (conflictingOverrides(identity, env))
    throw new Error(
      'Clear conflicting URL / TOKEN environment overrides before using automation with this private profile.',
    );
}
/**
 * The environment for a model turn or CLI subprocess, pinned to the profile this command loaded even if the
 * file changes during a flush.
 * @param {ListenerContext} ctx
 */
export function connectionEnv(ctx) {
  checkOverrides(ctx);
  const { env, identity, profile } = ctx;
  return {
    ...env,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_URL: identity.url,
    OPENRELAY_TOKEN: identity.token,
    OPENRELAY_LISTENER_TURN: profile,
  };
}
/** Whether this command runs inside a turn of the listener it names. @param {ListenerContext} ctx */
export const insideOwnTurn = ({ env, profile }) => env.OPENRELAY_LISTENER_TURN === profile;
/** Verify the exact CLI the host will run. The outer timeout allows for a slow startup
 * and the command's own 30-second request deadlines.
 * @param {ListenerContext} ctx
 */
export async function verifyIdentity(ctx) {
  const output = await processRun([process.execPath, ctx.cli, 'me'], {
    env: connectionEnv(ctx),
    timeout: 120000,
  });
  const actual = JSON.parse(output).principal;
  if (actual?.id !== ctx.identity.principal_id)
    throw new Error('Connection key does not match the saved profile identity.');
  if (actual.kind !== 'agent') throw new Error('Listener requires the matching Agent identity.');
}
/**
 * A state file, or null when it was written for another identity or instance.
 * @param {ListenerContext} ctx
 * @param {string} path
 */
export async function identityState({ identity }, path) {
  const value = await readJSON(path);
  return value?.principal_id === identity.principal_id && value.url === identity.url ? value : null;
}
/** Validate both mailbox probes against the saved identity.
 * @param {{agent:{id:string},pending:boolean,membership_cursor:string}} answer @param {string} principalId
 */
function checkedProbe(answer, principalId) {
  if (answer?.agent?.id !== principalId)
    throw new Error('Connection key does not match the saved profile identity.');
  if (typeof answer.pending !== 'boolean' || typeof answer.membership_cursor !== 'string')
    throw new Error('Invalid mailbox probe response.');
  return answer;
}
/**
 * Reuse the listener's connection for both attention probes. Preserve the non-native CLI's
 * profile check and keep server diagnostics out of its status file.
 * @param {ListenerContext} ctx
 * @param {boolean} [native]
 */
export async function probeMailbox(ctx, native = false) {
  if (!native) checkOverrides(ctx);
  let answer;
  try {
    if (!native && !(await readProfile(ctx.profile))) throw new Error('Missing profile.');
    answer = await ctx.api(route('probe'), { query: '?attention_only=1' });
  } catch (error) {
    if (error.status === 404)
      throw new Error(
        'This listener requires /probe. Upgrade the OpenRelay server or use summary --once to check manually.',
      );
    if (native) throw error;
    const failure = new Error('Runtime failed (1).');
    // An independent watch needs the cooldown, but no server diagnostics
    // belong in the persisted error or the standalone CLI result.
    if (ctx.nativeEngine === null)
      Object.assign(failure, { status: error.status, retryAfter: error.retryAfter });
    throw failure;
  }
  return checkedProbe(answer, ctx.identity.principal_id);
}

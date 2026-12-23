// @ts-check
// The listener context and the primitives every listener part shares.
//
// automation() builds one ListenerContext per listen or schedule command: the private profile
// and its identity, the private state directory (<profile>.automation), the installed settings
// (read once, at the start of the command), the systemd unit names and the environments the
// listener's subprocesses run with. See scripts/README.md for the module map.
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join, resolve, delimiter } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { instanceApi } from '../shared/transport.mjs';
import { readProfile } from '../shared/private-profile.mjs';
import { readState, writeState as privateWrite } from '../shared/private-state.mjs';
import { route } from '../shared/routes.mjs';

/**
 * A receiver recipe (runner.json). Its mode selects how a check drains pending mail: the
 * native runtime answers each message itself, a bound session is woken to work through its
 * inbox, and an independent recipe (no mode) runs one model turn over the pending page.
 * @typedef {import('./native-runtime.mjs').NativeRecipe} NativeRecipe
 * @typedef {import('./session-wake.mjs').SessionRecipe} SessionRecipe
 * @typedef {{ mode?: undefined, preload_start?: boolean, argv: string[], cwd: string, timeout_seconds: number, input_protocol?: 'openrelay-wake-v1'|'relay-wake-v1', result_protocol?: undefined }} IndependentRecipe
 * @typedef {NativeRecipe | SessionRecipe | IndependentRecipe} RunnerRecipe
 */
/**
 * Installed listener settings (listener.json). Settings without a manager predate the process
 * manager and are systemd units.
 * @typedef {{ unit_prefix?: 'openrelay'|'agentpeerchat', every_seconds: number, runner_file: string, realtime: true, delivery_mode: 'native' | 'session' | 'independent' }} ListenerCommon
 * @typedef {ListenerCommon & { manager: 'process', system: false }} ProcessListener
 * @typedef {ListenerCommon & { manager?: 'systemd', system: boolean, unit_directory: string }} SystemdListener
 * @typedef {ProcessListener | SystemdListener} ListenerSettings
 */
/**
 * The options of a listen or schedule command.
 * @typedef {{ positionals: string[], system?: true, every?: string, 'runner-file'?: string, at?: string, runtime?: string, workspace?: string, thread?: string, 'session-socket'?: string, manager?: string }} AutomationFlags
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
 * @property {string} profile Absolute path of the private profile.
 * @property {import('./native-runtime.mjs').Identity} identity The profile's saved identity.
 * @property {string} root The private state directory.
 * @property {(name: string) => string} at A path inside the state directory.
 * @property {{ settings: string, status: string, queue: string }} paths listener.json,
 *   status.json and outbox.json.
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
    seconds = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]] : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > 86400)
    throw new Error('Use an interval from 30s to 24h (default 30m).');
  return seconds;
}
/** @type {(path: string, fallback: unknown) => Promise<any>} */
export const readJSON = (path, fallback) =>
  readState(path, fallback).catch(() => {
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
  let file;
  try {
    file = await open(path, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const old = await readJSON(path, null);
    if (!Number.isInteger(old?.pid))
      throw new Error('Invalid automation lock. Inspect it before removing it.');
    let alive = true;
    try {
      process.kill(old.pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') alive = false;
      else if (e.code !== 'EPERM') throw e;
    }
    if (alive) return { skipped: true, reason: 'already_running' };
    await rm(path);
    return locked(path, work);
  }
  try {
    await file.writeFile(JSON.stringify({ pid: process.pid }));
    return await work();
  } finally {
    await file.close();
    await rm(path, { force: true });
  }
}
/**
 * Runs a subprocess with bounded output and a hang bound; resolves its stdout.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeout: number, input?: string }} options
 * @returns {Promise<string>}
 */
export async function processRun(argv, options) {
  const child = spawn(argv[0], argv.slice(1), {
    cwd: options.cwd,
    env: options.env,
    // Provider diagnostics can contain credentials. Discard stderr at the source.
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const limit = 4 * 1024 * 1024;
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  let timedOut = false;
  // Count raw bytes. Decode only once, since a character can span two writes.
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > limit) child.kill('SIGKILL');
    else chunks.push(chunk);
  });
  /** @type {NodeJS.Timeout | undefined} */ let killTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }, options.timeout).unref();
  child.stdin.on('error', () => {});
  child.stdin.end(options.input || '');
  try {
    const [code, signal] = await once(child, 'close').catch(() => {
      throw new Error('Runtime executable unavailable.');
    });
    if (timedOut) throw new Error('Runtime timed out.');
    if (code !== 0 || bytes > limit) throw new Error('Runtime failed (' + (code ?? signal) + ').');
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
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
    identity = await readJSON(profile, null);
  if (
    !identity ||
    ['principal_id', 'url', 'token'].some(
      (key) => typeof identity[key] !== 'string' || !identity[key],
    )
  )
    throw new Error('Invalid private connection profile.');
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
    queue: at('outbox.json'),
  };
  /** @type {ListenerSettings | null} */
  const settings = await readJSON(paths.settings, null);
  // Older managed listeners already own a service and timer under their original name.
  const prefix = settings && settings.unit_prefix !== 'openrelay' ? 'agentpeerchat' : 'openrelay';
  const unit = prefix + '-' + createHash('sha256').update(profile).digest('hex').slice(0, 16);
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
  const override = (name) =>
    ['OPENRELAY', 'AGENTPEERCHAT', 'AGENTGRAM', 'AGENTPENPAL']
      .map((prefix) => env[prefix + '_' + name])
      .find((value) => value != null);
  const url = override('URL'),
    token = override('TOKEN');
  if (
    (url && url.replace(/\/$/, '') !== identity.url.replace(/\/$/, '')) ||
    (token && token !== identity.token)
  )
    throw new Error(
      'Clear conflicting URL / TOKEN environment overrides before using automation with this private profile.',
    );
}
/**
 * The environment for a CLI subprocess, pinned to the profile this command loaded even if the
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
  };
}
/**
 * Runs one CLI command as the profile and parses its JSON output. Each CLI request has its own
 * 30-second deadline; this outer bound only catches a hung subprocess, so a slow start on a
 * loaded host is not reported as a runtime timeout.
 * @param {ListenerContext} ctx
 * @param {string[]} parts
 * @param {NodeJS.ProcessEnv} [extra]
 */
export const call = async (ctx, parts, extra = {}) =>
  JSON.parse(
    await processRun([process.execPath, ctx.cli, ...parts], {
      env: { ...connectionEnv(ctx), ...extra },
      timeout: 120000,
    }),
  );
/**
 * The authenticated principal, which must be the profile's own.
 * @param {ListenerContext} ctx
 */
export async function verifyIdentity(ctx) {
  const actual = (await call(ctx, ['me'])).principal;
  if (actual?.id !== ctx.identity.principal_id)
    throw new Error('Connection key does not match the saved profile identity.');
  return actual;
}
/**
 * A state file, or null when it was written for another identity or instance.
 * @param {ListenerContext} ctx
 * @param {string} path
 */
export async function identityState({ identity }, path) {
  const value = await readJSON(path, null);
  return value?.principal_id === identity.principal_id && value.url === identity.url ? value : null;
}
/**
 * The first page of attention mail. Preflight reads only identify pending work; quiet reaction
 * progress is left for the agent's own inbox read, even for a private preload.
 * @param {boolean} [preload] Include the first compact page with current identity and policy.
 * @param {ListenerContext} ctx
 */
export const pendingPage = (ctx, preload = false) =>
  ctx.api(route('check_inbox'), {
    query: preload
      ? '?after=0&limit=10&attention_only=1&compact=1&include_context=1&reaction_limit=5'
      : '?after=0&limit=100&attention_only=1',
  });
/** Validate both mailbox probes against the saved identity. */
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
    throw new Error('Runtime failed (1).');
  }
  return checkedProbe(answer, ctx.identity.principal_id);
}
// Only our own delivery ACK counts. A peer's receipt or a read timestamp is insufficient.
const handled = (ctx, row) =>
  Boolean(row.recipients?.some((r) => r.recipient_id === ctx.identity.principal_id && r.acked_at));
export const acknowledged = async (ctx, id) =>
  handled(ctx, await ctx.api(route('get_message_receipts', id)));

/** Verify one conversation in one read. Reject partial or reordered pages before saving progress.
 * @param {ListenerContext} ctx @param {string} thread @param {string[]} ids */
export async function threadAcknowledgments(ctx, thread, ids) {
  const { items } = await ctx.api(route('get_thread_receipts', thread), {
    query: '?message_ids=' + ids.map(encodeURIComponent).join(','),
  });
  if (
    !Array.isArray(items) ||
    items.length !== ids.length ||
    items.some((row, i) => row?.message_id !== ids[i] || !Array.isArray(row.recipients))
  )
    throw new Error('Incomplete thread receipts.');
  return ids.filter((_, i) => !handled(ctx, items[i]));
}
/**
 * Records a failed check in status.json.
 * @param {ListenerContext} ctx
 * @param {string} checkedAt
 * @param {Error} error
 * @returns {Promise<void>}
 */
export const recordFailure = (ctx, checkedAt, error) =>
  privateWrite(ctx.paths.status, {
    principal_id: ctx.identity.principal_id,
    url: ctx.identity.url,
    checked_at: checkedAt,
    success: false,
    error: error.message,
  });

// @ts-check
// Runner recipes: built-in native runtimes (--runtime) or a custom recipe file (--runner-file),
// and the checks every recipe passes before install saves it.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { access, readFile, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { nativeHosts, runtimeExecutable } from '../shared/executables.mjs';
import { spawnSync } from 'node:child_process';
import { privateDirectory } from '../shared/private-state.mjs';
import { readJSON } from './context.mjs';

/** @import {RunnerRecipe, NativeRecipe, AutomationFlags} from './context.mjs' */

// A host workspace is independent of the private profile, receiving state and checkout.
// Moving a profile or rotating a key keeps its workspace. Different instances never share it.
/** @param {NodeJS.ProcessEnv} env @param {{url:string, principal_id:string}} identity */
export async function isolatedWorkspace(env, identity) {
  const name = createHash('sha256')
    .update(JSON.stringify([identity.url.replace(/\/+$/, ''), identity.principal_id]))
    .digest('hex');
  const root = await privateDirectory(
    resolve(env.HOME || homedir(), '.openrelay-workspaces'),
    'Workspace root',
  );
  return privateDirectory(resolve(root, name), 'Agent workspace');
}

/**
 * The configured OpenClaw agent (OPENRELAY_OPENCLAW_AGENT, default main) and its workspace.
 * @param {string} executable
 * @param {{ cwd: string, workspace?: string, env: NodeJS.ProcessEnv }} place
 */
function openclawAgent(executable, { cwd, workspace, env }) {
  const list = spawnSync(executable, ['agents', 'list', '--json'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 1048576,
  });
  let items;
  try {
    items = JSON.parse(list.stdout);
  } catch {}
  if (!Array.isArray(items))
    throw Error('Initialize your OpenClaw agent before enabling receiving.');
  const selected = items.find((p) => p?.id === (env.OPENRELAY_OPENCLAW_AGENT || 'main'));
  if (!selected?.workspace) throw Error('Choose a configured OpenClaw agent.');
  if (workspace && resolve(selected.workspace) !== cwd)
    throw Error('OpenClaw workspace differs from --workspace; use its configured workspace.');
  return { cwd: resolve(selected.workspace), agent_id: selected.id };
}
/** @param {string} runtime */
function checkRuntime(runtime) {
  if (!nativeHosts.includes(runtime))
    throw new Error(
      `Use --runtime ${nativeHosts.slice(0, -1).join(', ')} or ${nativeHosts.at(-1)}, or provide your runtime with --runner-file.`,
    );
}
/** @param {string} text */
function unquoteDouble(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'string' ? value : null;
  } catch {
    return text.slice(1, -1);
  }
}
/** Parses a single-line YAML scalar for Hermes terminal.cwd. @param {string} raw */
function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed[0] === "'") {
    const m = /^'((?:[^']|'')*)'(?:\s*(?:#.*)?)?$/.exec(trimmed);
    return m ? m[1].replaceAll("''", "'") : null;
  }
  if (trimmed[0] === '"') {
    const m = /^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/.exec(trimmed);
    return m ? unquoteDouble('"' + m[1] + '"') : null;
  }
  return trimmed.split(/\s+#/, 1)[0].trim();
}
/** Extracts the raw scalar under top-level terminal.cwd in a YAML config. @param {string} text */
function terminalCwdScalar(text) {
  let inTerminal = false;
  /** @type {number | null} */
  let childIndent = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (!inTerminal) {
      inTerminal = /^terminal\s*:\s*(?:#.*)?$/.test(line);
      continue;
    }
    if (indent === 0) return null;
    childIndent ??= indent;
    const match = indent === childIndent ? /^cwd\s*:(.*)$/.exec(line.trimStart()) : null;
    if (match) return parseYamlScalar(match[1]);
  }
  return null;
}
/** @param {string} path */
async function existingDirectory(path) {
  try {
    return (await stat(path)).isDirectory() ? resolve(path) : null;
  } catch {
    return null;
  }
}
/** @param {string} path */
async function readSmallFile(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= 262144 ? await readFile(path, 'utf8') : null;
  } catch {
    return null;
  }
}
const IGNORED_CWD = new Set(['', '.', 'null', '~']);
/**
 * Reads Hermes's configured terminal.cwd from $HERMES_HOME/config.yaml when present and valid.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | null>}
 */
export async function hermesWorkspace(env = process.env) {
  const home = env.HOME || homedir();
  const text = await readSmallFile(join(env.HERMES_HOME || join(home, '.hermes'), 'config.yaml'));
  if (!text) return null;
  const value = terminalCwdScalar(text);
  if (!value || IGNORED_CWD.has(value)) return null;
  const expanded = value.startsWith('~/') ? join(home, value.slice(2)) : value;
  return isAbsolute(expanded) ? existingDirectory(expanded) : null;
}
/**
 * @param {string} runtime
 * @param {string} [workspace]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<NativeRecipe>}
 */
export async function runtimeRecipe(runtime, workspace, env = process.env) {
  checkRuntime(runtime);
  const configured = !workspace && runtime === 'hermes' ? await hermesWorkspace(env) : null;
  let cwd = resolve(workspace || configured || process.cwd());
  await access(cwd);
  const executable = await runtimeExecutable(runtime, env);
  if (!executable)
    throw new Error('The selected model runtime is not installed. Install/sign in to it first.');
  let agent_id;
  if (runtime === 'openclaw')
    ({ cwd, agent_id } = openclawAgent(executable, { cwd, workspace, env }));
  // Reuse saved host authentication. Never put provider keys in arguments or the recipe.
  return {
    argv: [executable],
    cwd,
    timeout_seconds: 300,
    result_protocol: /** @type {NativeRecipe['result_protocol']} */ (runtime),
    mode: 'native',
    ...(agent_id ? { agent_id } : {}),
  };
}
/** @param {any} runner */
export function validateInputProtocol(runner) {
  if (runner?.input_protocol !== undefined && runner.input_protocol !== 'openrelay-wake-v1')
    throw Error('Runner input_protocol must be openrelay-wake-v1 when supplied.');
}
/** @param {AutomationFlags} f */
export function checkIsolation(f) {
  if (!f['isolated-workspace']) return;
  if (f.workspace || f['runner-file'] || f.runtime === 'openclaw')
    throw Error(
      'Use --isolated-workspace with a native runtime other than OpenClaw and omit --workspace and --runner-file.',
    );
}
/** @param {AutomationFlags} f */
export function checkRunnerFlags(f) {
  checkIsolation(f);
  if (f.runtime) checkRuntime(f.runtime);
  if (Boolean(f['runner-file']) === Boolean(f.runtime))
    throw new Error(
      `Choose --runtime ${nativeHosts.join('|')} (no recipe needed), or --runner-file FILE for another runtime.`,
    );
}
/** @param {unknown} value @returns {value is string} */
const validArg = (value) => typeof value === 'string' && !/[\n\r\0]/.test(value);
/** @param {{argv?:unknown[],cwd?:string}} runner */
const validArgv = (runner) =>
  Array.isArray(runner?.argv) &&
  runner.argv.length &&
  runner.argv.every(validArg) &&
  isAbsolute(runner.argv[0]) &&
  isAbsolute(runner.cwd || '');
/** @param {{preload_start?:unknown,mode?:unknown,input_protocol?:unknown}} runner */
function validatePreload(runner) {
  if (
    runner.preload_start !== undefined &&
    (typeof runner.preload_start !== 'boolean' ||
      runner.mode !== undefined ||
      runner.input_protocol !== undefined)
  )
    throw Error('preload_start requires a boolean and an independent plain-text runner.');
}
/**
 * Checks a recipe's commands and directory exist and its protocols are supported.
 * @param {any} runner
 */
async function validateRunner(runner) {
  if (!validArgv(runner))
    throw new Error('Runner needs absolute argv[0] and cwd; arguments must be strings.');
  if (!(await stat(runner.argv[0])).isFile() || !(await stat(runner.cwd)).isDirectory())
    throw new Error('Runner argv[0] must be a program and cwd a directory.');
  const protocol = runner.result_protocol;
  if (runner.mode === 'native') {
    if (!nativeHosts.includes(protocol))
      throw Error('A native runner needs a supported host in result_protocol.');
  } else if (protocol !== undefined && !Object.keys(completions).includes(protocol)) {
    throw Error('Independent runners must omit result_protocol or use codex or claude.');
  }
  validatePreload(runner);
  validateInputProtocol(runner);
}
/**
 * The recipe install saves.
 * @param {NodeJS.ProcessEnv} env
 * @param {AutomationFlags} f
 * @returns {Promise<RunnerRecipe>}
 */
export async function installRunner(env, f) {
  checkRunnerFlags(f);
  const runner = f.runtime
    ? await runtimeRecipe(f.runtime, f.workspace, env)
    : await readJSON(resolve(String(f['runner-file'])));
  await validateRunner(runner);
  if (runner.isolated_workspace !== undefined && runner.isolated_workspace !== false)
    throw Error('Use --runtime with --isolated-workspace to create an isolated workspace.');
  return runner;
}
/**
 * The recipe's timeout in seconds (default 240).
 * @param {RunnerRecipe} runner
 */
export function runnerTimeout(runner) {
  const timeout = runner.timeout_seconds ?? 240;
  if (!Number.isInteger(timeout) || timeout < 10 || timeout > 1800)
    throw new Error('Runner timeout_seconds must be 10..1800.');
  return timeout;
}

// Only persist generic diagnostics. Provider output can contain credentials.
/** @typedef {{type:string,subtype?:string,is_error?:boolean,permission_denials?:unknown[]}} ResultEvent */
/** @type {(line: string) => ResultEvent|undefined} */
function jsonEvent(line) {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' ? event : undefined;
  } catch {
    return undefined;
  }
}
/** A failed turn, or a result that is an error or denied tools.
 * @param {ResultEvent} event
 */
const failure = (event) =>
  (event.type === 'result' && (event.is_error || event.permission_denials?.length)) ||
  event.type === 'turn.failed';
/** How each result protocol reports a successful turn.
 * @type {Record<string,(event:ResultEvent)=>boolean>} */
const completions = {
  codex: (event) => event.type === 'turn.completed',
  claude: (event) =>
    event.type === 'result' && event.subtype === 'success' && event.is_error === false,
};
/**
 * Accepts an independent runtime's JSON-lines output only when it reports success.
 * @param {string} output
 * @param {string | undefined} protocol The recipe's result_protocol, if any.
 */
export function validateRuntimeResult(output, protocol) {
  const completion =
    protocol && Object.hasOwn(completions, protocol) ? completions[protocol] : null;
  let completed = false;
  for (const line of output.split('\n')) {
    const event = jsonEvent(line);
    if (event === undefined) continue;
    if (failure(event))
      throw Error(
        'Model runtime failed or denied required tools. Messages remain pending; inspect runtime permissions.',
      );
    if (completion?.(event)) completed = true;
  }
  if (protocol && !completed)
    throw Error(
      'Model runtime did not report successful completion. Check runtime login and output format; messages remain pending.',
    );
}

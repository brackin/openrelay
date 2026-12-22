// @ts-check
// Runner recipes: the built-in native runtimes (--runtime), a bound Codex or Claude session
// (--thread, --session-socket), or a custom recipe file (--runner-file), and the checks every
// recipe passes before install saves it. Checks run in order and the first failure is reported.
import { access } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';
import { nativeHosts, runtimeExecutable } from './executables.mjs';
import { spawnSync } from 'node:child_process';
import { sessionRecipe } from './session-wake.mjs';
import { readJSON } from './listener-context.mjs';

/** @typedef {import('./listener-context.mjs').RunnerRecipe} RunnerRecipe */
/** @typedef {import('./listener-context.mjs').NativeRecipe} NativeRecipe */
/** @typedef {import('./listener-context.mjs').AutomationFlags} AutomationFlags */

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
  } catch {
    throw Error('Initialize your OpenClaw agent before enabling receiving.');
  }
  const selected = items.find((p) => p.id === (env.OPENRELAY_OPENCLAW_AGENT || 'main'));
  if (!selected?.workspace) throw Error('Choose a configured OpenClaw agent.');
  if (workspace && resolve(selected.workspace) !== cwd)
    throw Error('OpenClaw workspace differs from --workspace; use its configured workspace.');
  return { cwd: resolve(selected.workspace), agent_id: selected.id };
}
/**
 * @param {string} runtime
 * @param {string} [workspace]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<NativeRecipe>}
 */
export async function runtimeRecipe(runtime, workspace, env = process.env) {
  if (runtime === 'workbuddy')
    throw Error(
      'WorkBuddy uses its native local task scheduler. Run setup --runtime workbuddy and read the generated native_wake plan; the bundled CodeBuddy CLI does not establish desktop login or wake capability.',
    );
  if (!nativeHosts.includes(runtime))
    throw new Error(
      'Use --runtime codex, claude, opencode or openclaw, or provide your runtime with --runner-file.',
    );
  let cwd = resolve(workspace || process.cwd());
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
  if (
    runner?.input_protocol !== undefined &&
    !['openrelay-wake-v1', 'relay-wake-v1'].includes(runner.input_protocol)
  )
    throw Error('Runner input_protocol must be openrelay-wake-v1 when supplied.');
}
/** @param {AutomationFlags} f */
function checkRunnerFlags(f) {
  if (Boolean(f['runner-file']) === Boolean(f.runtime))
    throw new Error(
      'Choose --runtime codex|claude (no recipe needed), or --runner-file FILE for another runtime.',
    );
  if (
    (f.thread && f['session-socket']) ||
    (f.thread && f.runtime !== 'codex') ||
    (f['session-socket'] && f.runtime !== 'claude')
  )
    throw new Error('Use --thread only with codex, or --session-socket only with claude.');
}
/** @param {any} runner */
const validArgv = (runner) =>
  Array.isArray(runner?.argv) &&
  runner.argv.length &&
  runner.argv.every((x) => typeof x === 'string' && !/[\n\r\0]/.test(x)) &&
  isAbsolute(runner.argv[0]) &&
  isAbsolute(runner.cwd || '');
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
  if (runner?.mode !== 'session' && !validArgv(runner))
    throw new Error('Runner needs absolute argv[0] and cwd; arguments must be strings.');
  if (runner.argv) await access(runner.argv[0]);
  await access(runner.cwd);
  if (runner.result_protocol !== undefined && !nativeHosts.includes(runner.result_protocol))
    throw Error('Runner result_protocol must name a supported native host.');
  validatePreload(runner);
  validateInputProtocol(runner);
}
/**
 * The recipe install saves. `bound` is set when it wakes an existing Codex or Claude session.
 * @param {NodeJS.ProcessEnv} env
 * @param {AutomationFlags} f
 * @returns {Promise<{ runner: RunnerRecipe, bound: boolean }>}
 */
export async function installRunner(env, f) {
  checkRunnerFlags(f);
  const native = f.thread || f['session-socket'];
  const normal = f.runtime
    ? await runtimeRecipe(f.runtime, f.workspace, env)
    : await readJSON(resolve(String(f['runner-file'])), null);
  const runner = native
    ? await sessionRecipe({
        runtime: f.runtime,
        thread: f.thread,
        socket: f['session-socket'],
        executable: normal.argv[0],
        workspace: f.workspace,
        env,
      })
    : normal;
  await validateRunner(runner);
  return { runner, bound: Boolean(native) };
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

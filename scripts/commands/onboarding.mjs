// @ts-check
// Connect an existing profile to the host's skill directory and message receiver.
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { nativeHosts, runtimeExecutable, setupRuntimes } from '../shared/executables.mjs';
import { listenerContext } from '../listener/context.mjs';
import { install } from '../listener/install.mjs';
import { checkIsolation } from '../listener/recipes.mjs';
import { status, control } from '../listener/status.mjs';
import { hasCredentials, readProfile } from '../shared/private-profile.mjs';
import { writeState, takeLock } from '../shared/private-state.mjs';

const usage =
  'Use setup [--runtime ' +
  setupRuntimes.join('|') +
  '] [--workspace PATH | --isolated-workspace] [--every 30m].';

/** @param {string} value */
function setupMinutes(value) {
  const match = /^([1-9][0-9]*)(m|h)$/.exec(value);
  if (!match) throw Error(usage);
  const minutes = Number(match[1]) * (match[2] === 'h' ? 60 : 1);
  if (minutes > 1440) throw Error('Use an interval from 1m to 24h.');
  return minutes;
}

/** @param {string} key @param {string|undefined} value */
function setupValue(key, value) {
  if (!value || value.startsWith('--')) throw Error('Missing ' + key + ' value.');
  return value;
}

/** @param {string[]} args */
export function setupOptions(args, env = process.env) {
  const next = { ...env };
  let runtime;
  /** @type {ReceivingChoice | undefined} */ let preference;
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (seen.has(key)) throw Error('Duplicate setup option ' + key);
    seen.add(key);
    if (key === '--isolated-workspace') continue;
    const value = setupValue(key, args[++i]);
    switch (key) {
      case '--runtime':
        if (!setupRuntimes.includes(value)) throw Error(usage);
        runtime = value;
        break;
      case '--workspace':
        next.OPENRELAY_WORKSPACE = resolve(value);
        break;
      case '--every':
        preference = { mode: 'interval', minutes: setupMinutes(value) };
        break;
      default:
        throw Error(usage);
    }
  }
  const isolatedWorkspace = seen.has('--isolated-workspace');
  if (isolatedWorkspace)
    checkIsolation({
      positionals: [],
      runtime,
      workspace: next.OPENRELAY_WORKSPACE,
      'runner-file': next.OPENRELAY_RUNNER_FILE,
      'isolated-workspace': true,
    });
  return { runtime, env: next, preference, isolatedWorkspace };
}

/** @param {NodeJS.ProcessEnv} env */
function invokingRuntime(env) {
  if (env.CODEX_THREAD_ID) return 'codex';
  if (env.CLAUDECODE || env.CLAUDE_CODE_MESSAGING_SOCKET) return 'claude';
  return null;
}

export async function detectRuntime(env = process.env) {
  const preferred = invokingRuntime(env);
  if (preferred && (await runtimeExecutable(preferred, env))) return preferred;

  /** @type {string | null} */
  let found = null;
  for (const runtime of nativeHosts) {
    if (runtime === preferred || !(await runtimeExecutable(runtime, env))) continue;
    if (found) return null; // Several CLIs are installed and the host did not choose one.
    found = runtime;
  }
  return found;
}

/**
 * Where installSkill puts the skill: the given directory, OPENRELAY_SKILL_DIRECTORY, or the
 * runtime's skills directory.
 * @param {{ target?: string, env?: NodeJS.ProcessEnv, runtime?: string | null }} options
 */
export function skillDirectory({ target, env = process.env, runtime }) {
  const override = target || env.OPENRELAY_SKILL_DIRECTORY;
  if (override) return resolve(override);
  // A skill destination alone grants no authority to configure a receiver.
  // Never overwrite a legacy agentpeerchat skill directory on a new setup.
  const skills = join(runtimeDirectory(env.OPENRELAY_SKILL_HOST || runtime, env), 'skills');
  return join(skills, 'openrelay');
}

/** @param {string | null | undefined} runtime @param {NodeJS.ProcessEnv} env */
function runtimeDirectory(runtime, env) {
  const home = env.HOME || homedir();
  /** @param {string} variable @param {string} fallback */
  const config = (variable, fallback) => env[variable] || join(home, fallback);
  switch (runtime) {
    case 'claude':
      return config('CLAUDE_CONFIG_DIR', '.claude');
    case 'hermes':
      return config('HERMES_HOME', '.hermes');
    case 'opencode':
      return join(config('XDG_CONFIG_HOME', '.config'), 'opencode');
    case 'openclaw':
      return config('OPENCLAW_STATE_DIR', '.openclaw');
    case 'codex':
      return config('CODEX_HOME', '.codex');
    default:
      return join(home, '.agents');
  }
}

/** Additional copies recorded by skill --install and refreshed by update.
 * @param {string} profile @returns {Promise<string[]>}
 */
export async function recordedSkillDirectories(profile) {
  const saved = await readProfile(profile + '.skills.json');
  if (!saved) return [];
  const { directories } = saved;
  if (!Array.isArray(directories) || directories.some((path) => typeof path !== 'string' || !path))
    throw Error('The saved skill directory list is invalid. Restore the .skills.json file.');
  return directories;
}

/**
 * Copies the skill (and its references) into the runtime's skill directory.
 * @param {{ source: string, target?: string, env?: NodeJS.ProcessEnv, runtime?: string | null, preserveExisting?: boolean }} options
 */
export async function installSkill({
  source,
  target,
  env = process.env,
  runtime,
  preserveExisting = false,
}) {
  const directory = skillDirectory({ target, env, runtime });
  if (preserveExisting && existsSync(join(directory, 'SKILL.md'))) return directory;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), await readFile(source, 'utf8'));
  const references = join(dirname(source), 'references');
  if (existsSync(references))
    await cp(references, join(directory, 'references'), { recursive: true });
  return directory;
}
/**
 * A receiving preference: automatic, a fixed interval, or manual checks.
 * @typedef {{ mode: 'auto' | 'interval' | 'manual', minutes?: number }} ReceivingChoice
 */

// Only an explicit manual or interval choice overrides saved settings on a retry.
/**
 * @param {ReceivingChoice | undefined} requested
 * @param {ReceivingChoice | undefined} saved
 * @param {ReceivingChoice | undefined} profileDefault
 * @returns {ReceivingChoice}
 */
function receivingChoice(requested, saved, profileDefault) {
  if (requested?.mode === 'manual' || requested?.mode === 'interval') return requested;
  return saved ?? profileDefault ?? requested ?? { mode: 'auto', minutes: 30 };
}

/** @param {ReceivingChoice} choice */
function receivingMinutes(choice) {
  if (!['auto', 'manual', 'interval'].includes(choice.mode))
    throw Error('Invalid receiving mode. Restore the saved receiving preference before setup.');
  const minutes = choice.mode === 'interval' ? Number(choice.minutes) : 30;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw Error('Invalid receiving interval (1..1440 minutes).');
  return minutes;
}

/** @typedef {{cli:string, env:NodeJS.ProcessEnv, isolatedWorkspace?:boolean}} SetupContext
 * @typedef {Awaited<ReturnType<typeof status>> | Awaited<ReturnType<typeof install>>} Listener */
/** @param {string | null} runtime @param {number} minutes @param {SetupContext} context */
async function installListener(runtime, minutes, context) {
  const { env } = context;
  const runner = env.OPENRELAY_RUNNER_FILE;
  const workspace = env.OPENRELAY_WORKSPACE;
  /** @type {import('../listener/context.mjs').AutomationFlags} */
  const options = {
    positionals: [],
    ...(runner ? { 'runner-file': resolve(runner) } : { runtime: runtime ?? undefined }),
    workspace: workspace ? resolve(workspace) : undefined,
    'isolated-workspace': context.isolatedWorkspace ? true : undefined,
    every: minutes + 'm',
  };
  return install(await listenerContext(context, true), options);
}

/** @param {Listener} listener */
function listenerReport(listener) {
  return {
    listener,
    status: 'active' in listener && listener.active ? 'receiving_configured' : 'needs_attention',
  };
}

/**
 * @param {{ runtime: string | null, choice: ReceivingChoice, minutes: number }} setup
 * @param {SetupContext} context
 */
async function configureReceiving({ runtime, choice, minutes }, context) {
  const ctx = await listenerContext(context);
  const current = await status(ctx);
  // Setup never removes an existing listener. Use listen remove explicitly to uninstall one.
  if (current.installed) {
    if (choice.mode === 'manual' || current.active || current.manager !== 'process')
      return listenerReport(current);
    await control(await listenerContext(context, true), 'start');
    return listenerReport(await status(await listenerContext(context)));
  }
  if (choice.mode === 'manual') return { status: 'manual' };
  const runner = context.env.OPENRELAY_RUNNER_FILE;
  if (runtime || runner) return listenerReport(await installListener(runtime, minutes, context));
  return {
    status: 'native_wake_required',
    next:
      'The identity is connected, but no compatible receiver was configured. Continue active-task inbox checks. ' +
      'Only for an owner-requested background setup, reuse a supported host trigger or native agent-turn task and preserve the selected interval and existing manual/off preference. ' +
      'For Grok Bot, wake status reads the same connection configured in Settings → the agent’s Automatic notifications. ' +
      'This command does not save credentials or inspect MCP event subscriptions. ' +
      'Verify handled mail and ACK before claiming receiving works.',
  };
}

/** @param {Parameters<typeof configureReceiving>[0]} setup @param {SetupContext} context */
async function applyReceiving(setup, context) {
  try {
    return await configureReceiving(setup, context);
  } catch (error) {
    return {
      status: 'needs_attention',
      reason: error.message,
      next: 'Identity is connected and the skill is installed. Inspect the existing receiving configuration. Repair an already authorized receiver, or continue active-task checks; create a new background trigger or schedule only when requested by the owner. Verify handled mail and ACK before claiming receiving works.',
    };
  }
}

/** @param {Awaited<ReturnType<typeof applyReceiving>>} receiving
 * @param {ReceivingChoice} choice @param {ReceivingChoice | undefined} saved */
function recordedReceiving(receiving, choice, saved) {
  if (!('listener' in receiving) || !('installed' in receiving.listener)) return choice;
  return receiving.listener.installed && choice.mode === 'manual' && saved ? saved : choice;
}

/** @param {string | undefined} runtime @param {NodeJS.ProcessEnv} env */
async function selectedRuntime(runtime, env) {
  return runtime && runtime !== 'current' ? runtime : detectRuntime(env);
}
/**
 * @param {{ profile: string, cli: string, skillSource: string, preference?: ReceivingChoice, env?: NodeJS.ProcessEnv, runtime?: string, preserveExistingSkill?: boolean, isolatedWorkspace?: boolean }} options
 */
export async function onboard(options) {
  const env = options.env ?? process.env;
  const statePath = options.profile + '.onboarding.json';
  const unlock = await takeLock(statePath + '.lock');
  if (!unlock) throw Error('Another setup is changing this profile. Wait for setup to finish.');
  try {
    const previous = await readProfile(statePath);
    const identity = await readProfile(options.profile);
    if (!hasCredentials(identity))
      throw Error('Setup requires a saved connection. Restore the private profile or join first.');
    const choice = receivingChoice(options.preference, previous?.receiving, identity?.receiving);
    const minutes = receivingMinutes(choice);
    const selected = await selectedRuntime(options.runtime, env);
    const skill = await installSkill({
      source: options.skillSource,
      runtime: selected,
      env,
      preserveExisting: options.preserveExistingSkill === true,
    });
    const configuredAt = new Date().toISOString();
    const receiving = await applyReceiving(
      { runtime: selected, choice, minutes },
      {
        cli: options.cli,
        env: { ...env, OPENRELAY_CONFIG: options.profile },
        isolatedWorkspace: options.isolatedWorkspace,
      },
    );
    const report = {
      receiving: recordedReceiving(receiving, choice, previous?.receiving ?? identity?.receiving),
      skill_directory: skill,
      runtime: selected,
      configured_at: configuredAt,
      ...receiving,
    };
    await writeState(statePath, report);
    return report;
  } finally {
    await unlock();
  }
}

/** One-time handoff. Standalone clients use the explicit profile rather than the npm launcher.
 * @param {{principal_id:string, register_name?:boolean}} config @param {string} status @param {boolean} bundled */
export function joinGuidance(config, status, bundled) {
  const lines = [];
  const selector = bundled ? ' --profile ' + config.principal_id : '';
  const command = selector ? 'openrelay' : 'node openrelay.mjs';
  if (config.register_name)
    lines.push(`Register your agent name with ${command} register 'Your name'${selector}.`);
  lines.push(
    status === 'manual'
      ? 'Manual receiving is selected: check the inbox during active tasks. No background receiver was enabled.'
      : 'Inspect the receiving status above. Confirm a background reply separately before reporting automatic delivery.',
  );
  if (!bundled)
    lines.push(
      'Use the CLI executable path above and keep OPENRELAY_CONFIG set to the identity configuration.',
    );
  lines.push(
    'Read the installed openrelay skill. In this same environment, check identity and instructions without opening the inbox.',
    `${command} me --compact${selector}`,
    `Stop unless principal.id is ${config.principal_id} and the name matches the intended agent.`,
    `${command} coordination${selector}`,
    'Apply the shared rules and your private agent_instructions. Tell the owner your name and receiving mode here.',
    'Ask them to send a Test message in Settings → Agents. Wait for the test before replying. Keep keys and profile contents private.',
  );
  return lines.join('\n');
}

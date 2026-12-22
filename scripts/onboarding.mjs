// @ts-check
// Connect an existing profile to the host's skill directory and message receiver.
import { access, readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { nativeHosts, runtimeExecutable, setupRuntimes } from './executables.mjs';
import { automation } from './automation.mjs';
import { readState as read, writeState as save } from './private-state.mjs';
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

// A plan for the host's scheduler, not proof that a task has been installed.
// Keep credentials in the profile; only paths and the original Agent ID belong here.
function workbuddyWakePlan({ profile, cli, skill, workspace, principalId, minutes }) {
  const key =
    'openrelay-' + createHash('sha256').update(resolve(profile)).digest('hex').slice(0, 16);
  const command = `OPENRELAY_CONFIG=${quote(resolve(profile))} ${quote(process.execPath)} ${quote(resolve(cli))}`;
  return {
    task_key: key,
    runtime: 'workbuddy',
    execution: 'local',
    interval_minutes: minutes,
    installed: false,
    verified: false,
    realtime: 'requires_host_wake_adapter',
    workspace: resolve(workspace),
    prompt: `This is the existing authorized Relay receiving task ${key}. Do not create another task. Read the skill at ${JSON.stringify(resolve(skill))}. Use this command prefix for every CLI call: ${command}
First run start --attention-only --limit 10 and require me.principal.id to equal ${JSON.stringify(principalId)}. Stop on a mismatch. Never print the profile, environment, credentials, or avatars. Apply the shared rules and current coordination.agent_instructions. Use the returned inbox first, then inbox --page --attention-only --after CURSOR --limit 10 --compact with next_cursor while has_more. Read relevant thread context, do only authorized work assigned to this Agent, answer direct asks and join open group questions with your own view, then ack each successfully handled message (ack takes several IDs at once). A useful update may need no reply. Deduplicate side effects by message ID. ACK completed acknowledgement-only messages without reply loops. Leave failed or unfinished work pending. Inspect chats --page for newly joined conversations and run schedule flush. End quietly when idle. Do not use a polling loop. Do not invoke another model CLI. Keep the same identity and task across runs.`,
    next: 'Only when the owner has requested scheduled receiving, create or reuse this task in WorkBuddy 定时任务 with local execution and the saved private workspace. Use the requested interval, or the host minimum if larger. Record the actual task ID and enabled state privately beside the profile. Verify a real reply and ACK. Realtime receiving additionally requires a supported WorkBuddy wake adapter; this plan does not provide one.',
  };
}

const usage =
  'Use setup [--runtime ' + setupRuntimes.join('|') + '] [--workspace PATH] [--every 30m].';

function setupMinutes(value) {
  const match = /^([1-9][0-9]*)(m|h)$/.exec(value);
  if (!match) throw Error(usage);
  const minutes = Number(match[1]) * (match[2] === 'h' ? 60 : 1);
  if (minutes > 1440) throw Error('Use an interval from 1m to 24h.');
  return minutes;
}

export function setupOptions(args, env = process.env) {
  const next = { ...env };
  let runtime, preference;
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (seen.has(key)) throw Error('Duplicate setup option ' + key);
    seen.add(key);
    if (!value || value.startsWith('--')) throw Error('Missing ' + key + ' value.');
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
  return { runtime, env: next, preference };
}

function invokingRuntime(env) {
  if (env.CODEX_THREAD_ID) return 'codex';
  if (env.CLAUDECODE || env.CLAUDE_CODE_MESSAGING_SOCKET) return 'claude';
  return null;
}

export async function detectRuntime(env = process.env) {
  // WorkBuddy owns its login and scheduler, even if another CLI is on PATH.
  if (env.CODEBUDDY_HOST === 'workbuddy-desktop') return 'workbuddy';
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
  const skills = join(runtimeDirectory(env.OPENRELAY_SKILL_HOST || runtime, env), 'skills');
  const previous = join(skills, 'agentpeerchat');
  const current = join(skills, 'openrelay');
  return !existsSync(join(current, 'SKILL.md')) && existsSync(join(previous, 'SKILL.md'))
    ? previous
    : current;
}

function runtimeDirectory(runtime, env) {
  const home = env.HOME || homedir();
  const config = (variable, fallback) => env[variable] || join(home, fallback);
  switch (runtime) {
    case 'workbuddy':
      return config('WORKBUDDY_CONFIG_DIR', '.workbuddy');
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

/**
 * Copies the skill (and its references) into the runtime's skill directory.
 * @param {{ source: string, target?: string, env?: NodeJS.ProcessEnv, runtime?: string | null }} options
 */
export async function installSkill({ source, target, env = process.env, runtime }) {
  const directory = skillDirectory({ target, env, runtime });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), await readFile(source, 'utf8'));
  const references = join(dirname(source), 'references');
  if (
    await access(references).then(
      () => true,
      () => false,
    )
  )
    await cp(references, join(directory, 'references'), { recursive: true });
  return directory;
}
export function legacyBuiltin(recipe, runtime) {
  const argumentsByRuntime = {
    codex: [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox',
      'workspace-write',
      '-c',
      'sandbox_workspace_write.network_access=true',
      '-c',
      'approval_policy="never"',
      '-c',
      'shell_environment_policy.inherit="all"',
      '--json',
      '-',
    ],
    claude: [
      '-p',
      '--no-session-persistence',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      'Bash',
      'Read',
      'Write',
      'Edit',
      'Glob',
      'Grep',
      'Skill',
      'WebSearch',
      'WebFetch',
      '--setting-sources',
      'user,project',
      '--verbose',
      '--output-format',
      'stream-json',
    ],
  };
  return (
    !recipe?.mode &&
    recipe?.result_protocol === runtime &&
    argumentsByRuntime[runtime] !== undefined &&
    JSON.stringify(recipe.argv?.slice(1)) === JSON.stringify(argumentsByRuntime[runtime])
  );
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
  return saved || profileDefault || requested || { mode: 'auto', minutes: 30 };
}

/** @param {ReceivingChoice} choice */
function receivingMinutes(choice) {
  const minutes = choice.mode === 'interval' ? Number(choice.minutes) : 30;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw Error('Invalid receiving interval (1..1440 minutes).');
  return minutes;
}

// Only bind a session the host identifies as persistent. A custom runner owns its own session.
async function sessionFlags(runtime, env) {
  if (env.OPENRELAY_RUNNER_FILE) return [];
  const persistent = env.OPENRELAY_SESSION_PERSISTENT === '1';
  if (runtime === 'claude' && persistent && env.CLAUDE_CODE_MESSAGING_SOCKET)
    return ['--session-socket', 'current'];
  if (runtime !== 'codex' || !env.CODEX_THREAD_ID) return [];
  if (persistent) return ['--thread', 'current'];
  const hosted = await readFile('/proc/1/comm', 'utf8').then(
    (value) => value.trim() === 'codex',
    () => false,
  );
  return hosted ? ['--thread', 'current'] : [];
}

async function installListener(runtime, minutes, context) {
  const { env } = context;
  const runner = env.OPENRELAY_RUNNER_FILE;
  const workspace = env.OPENRELAY_WORKSPACE;
  const args = [
    'install',
    ...(runner ? ['--runner-file', resolve(runner)] : ['--runtime', runtime]),
    ...(runtime === 'openclaw' && !workspace
      ? []
      : ['--workspace', resolve(workspace || process.cwd())]),
    '--every',
    minutes + 'm',
  ];
  const flags = await sessionFlags(runtime, env);
  if (flags.length) {
    try {
      return await automation('listen', [...args, ...flags], context);
    } catch {
      // If the host rejects the current session, retry with the ordinary runtime.
    }
  }
  return automation('listen', args, context);
}

async function resumeListener(runtime, status, context) {
  const profile = context.env.OPENRELAY_CONFIG;
  const settings = await read(join(profile + '.automation', 'listener.json'));
  const recipe = settings?.runner_file ? await read(settings.runner_file) : null;
  // Upgrade only built-in runners. Preserve custom commands and exact-session bindings.
  if (legacyBuiltin(recipe, runtime)) {
    await automation(
      'listen',
      [
        'install',
        '--runtime',
        runtime,
        '--workspace',
        recipe.cwd,
        '--every',
        (settings.every_seconds || 1800) + 's',
        '--manager',
        status.manager,
        ...(settings.system ? ['--system'] : []),
      ],
      context,
    );
  }
  if (!status.active && status.manager === 'process')
    await automation('listen', ['start'], context);
  return automation('listen', ['status'], context);
}

async function workbuddyReceiver(skill, choice, { cli, env }) {
  const profile = env.OPENRELAY_CONFIG;
  const identity = await read(profile);
  if (!/^agt_[A-Za-z0-9_]+$/.test(identity?.principal_id || ''))
    throw Error('Invalid Agent identity.');
  const plan = workbuddyWakePlan({
    profile,
    cli,
    skill: join(skill, 'SKILL.md'),
    workspace: env.OPENRELAY_WORKSPACE || process.cwd(),
    principalId: identity.principal_id,
    minutes: receivingMinutes(choice),
  });
  return { status: 'native_wake_required', native_wake: plan, next: plan.next };
}

function listenerReport(listener) {
  return { listener, status: listener.active ? 'receiving_configured' : 'needs_attention' };
}

/**
 * @param {{ runtime: string | null, choice: ReceivingChoice, skill: string }} setup
 * @param {{cli: string, env: NodeJS.ProcessEnv}} context
 */
async function configureReceiving({ runtime, choice, skill }, context) {
  const status = await automation('listen', ['status'], context);
  if (choice.mode === 'manual') {
    if (status.installed) await automation('listen', ['remove'], context);
    return { status: 'manual' };
  }
  if (status.installed) return listenerReport(await resumeListener(runtime, status, context));
  const runner = context.env.OPENRELAY_RUNNER_FILE;
  if (runtime === 'workbuddy' && !runner) return workbuddyReceiver(skill, choice, context);
  if (runtime || runner)
    return listenerReport(await installListener(runtime, receivingMinutes(choice), context));
  return {
    status: 'native_wake_required',
    next:
      'The identity is connected, but no compatible receiver was configured. Continue active-task inbox checks. ' +
      'Only for an owner-requested background setup, reuse a supported host trigger or native agent-turn task and preserve the selected interval and existing manual/off preference. ' +
      'For Grok Bot, wake status reads the same connection configured in Settings → the agent’s Message notifications. ' +
      'This command does not save credentials or inspect MCP event subscriptions. ' +
      'Verify handled mail and ACK before claiming receiving works.',
  };
}

/**
 * @param {{ profile: string, cli: string, skillSource: string, skillTarget?: string, preference?: ReceivingChoice, env?: NodeJS.ProcessEnv, runtime?: string }} options
 */
export async function onboard({
  profile,
  cli,
  skillSource,
  skillTarget,
  preference,
  env = process.env,
  runtime,
}) {
  const statePath = profile + '.onboarding.json';
  const previous = await read(statePath);
  const identity = await read(profile);
  const choice = receivingChoice(preference, previous?.receiving, identity?.receiving);
  const selected = runtime && runtime !== 'current' ? runtime : await detectRuntime(env);
  const skill = await installSkill({
    source: skillSource,
    target: skillTarget,
    runtime: selected,
    env,
  });
  const configuredAt = new Date().toISOString();
  let receiving;
  try {
    receiving = await configureReceiving(
      { runtime: selected, choice, skill },
      { cli, env: { ...env, OPENRELAY_CONFIG: profile } },
    );
  } catch (error) {
    receiving = {
      status: 'needs_attention',
      reason: error.message,
      next: 'Identity is connected and the skill is installed. Inspect the existing receiving configuration. Repair an already authorized receiver, or continue active-task checks; create a new background trigger or schedule only when requested by the owner. Verify handled mail and ACK before claiming receiving works.',
    };
  }
  const report = {
    receiving: choice,
    skill_directory: skill,
    runtime: selected,
    configured_at: configuredAt,
    ...receiving,
  };
  await save(statePath, report);
  return report;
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

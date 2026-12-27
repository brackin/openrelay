#!/usr/bin/env node
// @ts-check

import { readFile, readdir, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  conflictingOverrides,
  readProfile,
  profileHomes,
  profileDirectory,
} from '../scripts/shared/private-profile.mjs';
import { prepareTransport } from '../scripts/shared/transport.mjs';
import {
  onboard,
  installSkill,
  recordedSkillDirectories,
  detectRuntime,
  setupOptions,
} from '../scripts/commands/onboarding.mjs';
import { validateInstallFlags } from '../scripts/listener/install.mjs';
import { automation, parseAutomationFlags } from '../scripts/listener/automation.mjs';
import { cliHelp, cliOptionTokens } from '../scripts/commands/help.mjs';
import { serveStdio } from './mcp-stdio.mjs';
import { writeState } from '../scripts/shared/private-state.mjs';

const bundled = typeof __OPENRELAY_CLIENT_VERSION__ === 'string';

function clientLayout() {
  const root = bundled ? import.meta.dirname : dirname(import.meta.dirname);
  const sources = bundled ? root : join(root, 'scripts');
  return {
    sources,
    clientPath: join(sources, bundled ? 'client.mjs' : 'agent.mjs'),
    skillPath: bundled ? join(root, 'SKILL.md') : join(root, 'skills', 'openrelay', 'SKILL.md'),
    packagePath: join(root, 'package.json'),
  };
}
/** @typedef {ReturnType<typeof clientLayout>} ClientLayout */
/**
 * Applies --profile AGENT_ID, given at most once, and removes it from the arguments. It selects
 * that agent's saved profile, or must name the agent of an explicit OPENRELAY_CONFIG.
 * @param {string[]} args
 * @param {ReturnType<typeof cliOptionTokens>} optionTokens
 */
async function applyProfile(args, optionTokens) {
  const profileOptions = optionTokens.filter(({ value }) => value === '--profile');
  if (profileOptions.length > 1) throw new Error('Select one --profile AGENT_ID.');
  if (!profileOptions.length) return;
  const profileAt = profileOptions[0].index;
  const id = args[profileAt + 1];
  if (!/^agt_[A-Za-z0-9_]+$/.test(id || ''))
    throw new Error('Provide a valid agent ID after --profile.');
  const path = process.env.OPENRELAY_CONFIG || join(await profileDirectory(id), 'config.json');
  const saved = await readProfile(path);
  if (!saved || saved.principal_id !== id)
    throw Error(
      'The selected profile is missing or belongs to a different Agent. It was not replaced.',
    );
  if (conflictingOverrides(saved))
    throw Error(
      'Connection overrides conflict with the selected profile. Clear OPENRELAY_URL and OPENRELAY_TOKEN.',
    );
  process.env.OPENRELAY_CONFIG = path;
  args.splice(profileAt, 2);
  return id;
}
/**
 * Each saved agent profile in one configuration home, by agent ID.
 * @param {string} name
 */
async function savedProfiles(name) {
  const profiles = join(homedir(), '.config', name);
  /** @type {string[]} */ let entries = [];
  try {
    entries = await readdir(profiles);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const found = [];
  for (const id of entries.filter((id) => /^agt_[A-Za-z0-9_]+$/.test(id))) {
    const path = join(profiles, id, 'config.json');
    try {
      await access(path);
      found.push([id, path]);
    } catch {}
  }
  return found;
}
/** Without a selected connection, selects the only saved agent profile, if there is one. */
async function selectProfile() {
  if (process.env.OPENRELAY_CONFIG || process.env.OPENRELAY_TOKEN) return;
  // A retired selection must not make an unrelated saved identity the implicit default.
  if (
    process.env.AGENTPEERCHAT_CONFIG ||
    process.env.AGENTPEERCHAT_TOKEN ||
    process.env.AGENTPEERCHAT_URL
  )
    throw Error('Select the intended identity with OPENRELAY_CONFIG or --profile AGENT_ID.');
  const found = new Map();
  // The current home is read last, so its profile wins over an older copy of the same agent.
  for (const name of profileHomes.toReversed())
    for (const [id, path] of await savedProfiles(name)) found.set(id, path);
  if (found.size === 1) process.env.OPENRELAY_CONFIG = [...found.values()][0];
  else if (found.size > 1)
    throw new Error('Multiple agent profiles found. Select one with --profile AGENT_ID.');
}
/** @param {unknown} value */
const printJSON = (value) => console.log(JSON.stringify(value, null, 2));
/**
 * skill --install [DIRECTORY] [--listen LISTENER_OPTIONS]: the directory, and the listener
 * options when --listen asks to install one.
 * @param {string[]} args
 */
function skillInstallOptions(args) {
  if (args[1] !== '--install') throw Error('Use openrelay skill --install [DIRECTORY].');
  const target = args[2] && !args[2].startsWith('--') ? args[2] : undefined;
  const listenerArgs = args.slice(target ? 3 : 2);
  const index = listenerArgs.indexOf('--listen');
  if (index === -1 && listenerArgs.length) throw Error('Extra skill options require --listen.');
  if (index !== -1) {
    if (listenerArgs.lastIndexOf('--listen') !== index) throw Error('Use --listen once.');
    listenerArgs.splice(index, 1);
    const flags = parseAutomationFlags(listenerArgs);
    if (flags.positionals.length) throw Error('Unexpected positional value after --listen.');
    validateInstallFlags(flags);
  }
  return { target, listen: index !== -1, listenerArgs };
}
/**
 * The saved receiving preference, read before any installed file is replaced. Parser errors
 * must never quote credential contents in CLI output.
 */
async function savedReceiving() {
  const profile = process.env.OPENRELAY_CONFIG;
  if (!profile) return null;
  const identity = await readProfile(profile);
  let previous;
  try {
    previous = await readProfile(profile + '.onboarding.json');
  } catch {
    throw new Error(
      'The saved receiving information is unreadable or invalid. Restore it before updating the skill; nothing was changed.',
    );
  }
  return previous?.receiving ?? identity?.receiving ?? null;
}
/**
 * Records, beside the selected profile, where skill --install put the skill, so that update
 * refreshes that copy too. The profile itself is not touched.
 * @param {string} directory
 */
async function recordSkillDirectory(directory) {
  const profile = process.env.OPENRELAY_CONFIG;
  if (!profile || !(await readProfile(profile))) return;
  const directories = await recordedSkillDirectories(profile);
  if (!directories.includes(directory))
    await writeState(profile + '.skills.json', {
      directories: [...directories, directory].slice(-8),
    });
}
/**
 * skill prints the skill; skill --install installs it, and with --listen a listener too.
 * @param {string[]} args
 * @param {string} skillPath
 */
async function skillCommand(args, skillPath) {
  if (args.length === 1) {
    console.log(await readFile(skillPath, 'utf8'));
    process.exit(0);
  }
  const { target, listen, listenerArgs } = skillInstallOptions(args);
  await selectProfile();
  const receiving = listen ? null : await savedReceiving();
  const runtime = await detectRuntime();
  const installed = await installSkill({ source: skillPath, target, runtime });
  await recordSkillDirectory(installed);
  console.log('Relay skill installed at ' + join(installed, 'SKILL.md'));
  if (listen)
    printJSON(await automation(['install', ...listenerArgs], { cli: resolve(process.argv[1]) }));
  // A documentation update must not install, restart, or remove a receiver.
  else
    printJSON({
      status: 'skill_installed',
      skill_directory: installed,
      receiving,
      receiving_changed: false,
      next: 'Skill updated. Existing identity and receiving configuration are unchanged; receiving health was not checked. Use setup or --listen only for an owner-requested receiving setup.',
    });
  process.exit(0);
}
/**
 * setup configures receiving for the selected profile.
 * @param {string[]} args
 * @param {string} skillPath
 */
async function setupCommand(args, skillPath) {
  if (!process.env.OPENRELAY_CONFIG) throw Error('Join your instance first.');
  const options = setupOptions(args.slice(1));
  printJSON(
    await onboard({
      profile: process.env.OPENRELAY_CONFIG,
      cli: resolve(process.argv[1]),
      skillSource: skillPath,
      ...options,
    }),
  );
  process.exit(0);
}
/**
 * join's arguments for the installer: an invitation, or the connection read from stdin.
 * @param {string[]} args
 */
const joinArguments = (args) =>
  args.includes('--invite') ? args.slice(1) : ['--from-stdin', ...args.slice(1)];
/**
 * What the installer and the client read about this installation: where its files are and the
 * executable the host runs.
 * @param {ClientLayout} layout
 */
const bundledEnvironment = ({ sources, clientPath }) => ({
  OPENRELAY_BUNDLED_DIRECTORY: sources,
  OPENRELAY_BUNDLED_CLIENT: clientPath,
  OPENRELAY_EXECUTABLE: resolve(process.argv[1]),
});
/**
 * Run the client or installer in the launcher's process. Capture the original executable before
 * setting argv as if Node launched the module directly. The host can cancel the same PID, and
 * stdin, output, exit status and unhandled rejections belong to the command.
 * @param {string[]} args
 * @param {ClientLayout} layout
 */
function clientEntry(args, layout) {
  Object.assign(process.env, bundledEnvironment(layout));
  const joining = args[0] === 'join';
  const entry = joining ? join(layout.sources, 'install.mjs') : layout.clientPath;
  process.argv = [process.argv[0], entry, ...(joining ? joinArguments(args) : args)];
  return joining ? pathToFileURL(entry).href : 'client';
}
/**
 * listen prints its result, or its error with exit status 1.
 * @param {string[]} args
 */
async function listenCommand(args) {
  try {
    const result = await automation(args.slice(1), { cli: resolve(process.argv[1]) });
    printJSON(result);
    if (args[1] === 'run' && result && 'success' in result && result.success === false)
      process.exitCode = 1;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0);
}
/** Runs a wrapper command or selects the client or installer. */
async function main() {
  await prepareTransport();
  const args = process.argv.slice(2);
  const optionTokens = cliOptionTokens(args);
  // Resolve help before touching a profile, parsing private input, or mutating files.
  const help = cliHelp(args, { wrapper: true, optionTokens });
  if (help !== null) {
    console.log(help);
    process.exit(0);
  }
  if (process.env.OPENRELAY_CONFIG)
    process.env.OPENRELAY_CONFIG = resolve(process.env.OPENRELAY_CONFIG);
  const profileId = await applyProfile(args, optionTokens);
  const layout = clientLayout();
  const command = args[0];
  if (command === '--version' || command === 'version') {
    console.log(JSON.parse(await readFile(layout.packagePath, 'utf8')).version);
    process.exit(0);
  }
  if (command === 'skill') return skillCommand(args, layout.skillPath);
  if (command !== 'join') await selectProfile();
  if (command === 'mcp') {
    Object.assign(process.env, bundledEnvironment(layout));
    return serveStdio(args.slice(1), layout.clientPath, profileId);
  }
  if (command === 'setup') return setupCommand(args, layout.skillPath);
  if (command === 'listen') return listenCommand(args);
  return clientEntry(args, layout);
}

// Only the package entry selects a saved profile. A direct download stays standalone,
// even if copied beside another installation. Keep command failures outside the setup catch.
const launcher = !bundled || import.meta.url.endsWith('?launcher');
const entry = launcher
  ? await main().catch((error) => {
      console.error(error instanceof Error ? error.message : 'Unable to complete the command.');
      process.exitCode = 1;
    })
  : 'client';

if (entry === 'client') await import('../scripts/agent.mjs');
else if (entry) await import(entry);

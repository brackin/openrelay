#!/usr/bin/env node
// @ts-check

import { readFile, readdir, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readProfile, profileHomes, profileDirectory } from '../scripts/private-profile.mjs';
import { adoptLegacyEnvironment, relaunchWithProxy } from '../scripts/client-transport.mjs';
import { onboard, installSkill, detectRuntime, setupOptions } from '../scripts/onboarding.mjs';
import { automation, parseAutomationFlags } from '../scripts/automation.mjs';
import { wrapperHelp, cliHelp, cliOptionTokens } from '../scripts/cli-help.mjs';
import { serveStdio } from '../scripts/mcp-stdio.mjs';
import { readState, writeState } from '../scripts/private-state.mjs';

// Accept legacy connection variables without exposing their values.
adoptLegacyEnvironment();
/**
 * Where the commands, skill and package metadata are. A release bundle ships client.mjs beside
 * this file; a Git source install keeps the commands in scripts/ and the skill in
 * skills/openrelay. Both layouts resolve without a build step.
 */
async function clientLayout() {
  const directory = dirname(fileURLToPath(import.meta.url));
  const bundled = await access(join(directory, 'client.mjs')).then(
    () => true,
    () => false,
  );
  if (bundled)
    return {
      sources: directory,
      clientPath: join(directory, 'client.mjs'),
      skillPath: join(directory, 'SKILL.md'),
      packagePath: join(directory, 'package.json'),
    };
  const sources = resolve(directory, '..', 'scripts');
  return {
    sources,
    clientPath: join(sources, 'agent.mjs'),
    skillPath: resolve(directory, '..', 'skills', 'openrelay', 'SKILL.md'),
    packagePath: resolve(directory, '..', 'package.json'),
  };
}
/** @typedef {Awaited<ReturnType<typeof clientLayout>>} ClientLayout */
/**
 * Applies --profile AGENT_ID, given at most once, and removes it from the arguments. It selects
 * that agent's saved profile, or must name the agent of an explicit OPENRELAY_CONFIG.
 * @param {string[]} args
 * @param {ReturnType<typeof cliOptionTokens>} optionTokens
 */
async function applyProfile(args, optionTokens) {
  const profileOptions = optionTokens.filter(({ value }) => value === '--profile');
  if (profileOptions.length > 1) throw new Error('Select one --profile AGENT_ID.');
  const profileAt = profileOptions[0]?.index ?? -1;
  if (profileAt === -1) return;
  const id = args[profileAt + 1];
  if (!/^agt_[A-Za-z0-9_]+$/.test(id || ''))
    throw new Error('Provide a valid agent ID after --profile.');
  if (process.env.OPENRELAY_CONFIG) {
    const saved = await readProfile(process.env.OPENRELAY_CONFIG);
    if (saved?.principal_id !== id)
      throw Error(
        'The explicit private configuration belongs to a different Agent. It was not replaced.',
      );
  } else process.env.OPENRELAY_CONFIG = join(await profileDirectory(id), 'config.json');
  args.splice(profileAt, 2);
  return id;
}
/**
 * Each saved agent profile in one configuration home, by agent ID.
 * @param {string} name
 */
async function savedProfiles(name) {
  const profiles = join(homedir(), '.config', name);
  let entries = [];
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
  const installArgs = args.slice(target ? 3 : 2),
    listen = installArgs.includes('--listen');
  if (!listen && installArgs.length) throw Error('Extra skill options require --listen.');
  if (installArgs.filter((value) => value === '--listen').length > 1)
    throw Error('Use --listen once.');
  const listenerArgs = installArgs.filter((value) => value !== '--listen');
  if (listen && parseAutomationFlags(listenerArgs).positionals.length)
    throw Error('Unexpected positional value after --listen.');
  return { target, listen, listenerArgs };
}
/**
 * The saved receiving preference, read before any installed file is replaced. Parser errors
 * must never quote credential contents in CLI output.
 */
async function savedReceiving() {
  const profile = process.env.OPENRELAY_CONFIG;
  const identity = profile ? await readProfile(profile) : null;
  let previous;
  try {
    previous = profile ? await readProfile(profile + '.onboarding.json') : null;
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
  const path = profile + '.skills.json';
  const saved = await readState(path, null).catch(() => null);
  const directories = Array.isArray(saved?.directories)
    ? saved.directories.filter((/** @type {unknown} */ value) => typeof value === 'string')
    : [];
  if (!directories.includes(directory))
    await writeState(path, { directories: [...directories, directory].slice(-8) });
}
/**
 * skill prints the skill; skill --install installs it, and with --listen a listener too.
 * @param {string[]} args
 * @param {string} skillPath
 */
async function skillCommand(args, skillPath) {
  const skill = await readFile(skillPath, 'utf8');
  if (args.length === 1) {
    console.log(skill);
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
    printJSON(
      await automation('listen', ['install', ...listenerArgs], { cli: resolve(process.argv[1]) }),
    );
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
 * listen and schedule print their result, or their error with exit status 1.
 * @param {'listen' | 'schedule'} command
 * @param {string[]} args
 */
async function automationCommand(command, args) {
  try {
    printJSON(await automation(command, args.slice(1), { cli: resolve(process.argv[1]) }));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0);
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
  return pathToFileURL(entry).href;
}
/** @param {string} command @returns {command is 'listen' | 'schedule'} */
const automationName = (command) => command === 'listen' || command === 'schedule';
/** Runs a wrapper command or returns the client or installer module to import. */
async function main() {
  await relaunchWithProxy();
  const layout = await clientLayout();
  const args = process.argv.slice(2);
  const optionTokens = cliOptionTokens(args);
  // Resolve help before touching a profile, parsing private input, or mutating files.
  const help = cliHelp(args, { wrapper: true });
  if (help !== null) {
    console.log(help);
    process.exit(0);
  }
  if (process.env.OPENRELAY_CONFIG)
    process.env.OPENRELAY_CONFIG = resolve(process.env.OPENRELAY_CONFIG);
  const profileId = await applyProfile(args, optionTokens);
  const command = args[0];
  if (command === '--version') {
    console.log(JSON.parse(await readFile(layout.packagePath, 'utf8')).version);
    process.exit(0);
  }
  if (!command) {
    console.log(wrapperHelp);
    process.exit(0);
  }
  if (command === 'skill') return skillCommand(args, layout.skillPath);
  if (command !== 'join') await selectProfile();
  if (command === 'mcp') {
    Object.assign(process.env, bundledEnvironment(layout));
    return serveStdio(args.slice(1), layout.clientPath, profileId);
  }
  if (command === 'setup') return setupCommand(args, layout.skillPath);
  if (automationName(command)) return automationCommand(command, args);
  return clientEntry(args, layout);
}

/** @type {string | void} */
let client = undefined;
try {
  client = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to complete the command.');
  process.exitCode = 1;
}
// Outside the try, so a failure the client does not handle itself is reported exactly as it was
// when the client was the entry point of its own process.
if (client) await import(client);

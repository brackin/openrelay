#!/usr/bin/env node
// @ts-check

import { createInterface } from 'node:readline/promises';
import { readdir, readFile, writeFile, mkdir, chmod, access } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  connectionInput,
  hasCredentials,
  assertProfileTarget,
  profileDirectory,
  profileEnvironment,
} from './shared/private-profile.mjs';
import { privateDirectory, takeLock } from './shared/private-state.mjs';
import { instanceAddress, instanceApi, prepareTransport } from './shared/transport.mjs';
import { setupRuntimes } from './shared/executables.mjs';
import { joinGuidance, onboard } from './commands/onboarding.mjs';
import { ROUTES } from './shared/routes.mjs';
import {
  baseOf,
  invitationConfig,
  resolveCredentials,
  clearPairingProof,
} from './commands/invitations.mjs';
/** @import {JoinConfig, JoinProfile} from './commands/invitations.mjs' */

await prepareTransport();
/** Copy the same helper modules npm includes in a source package.
 * @param {string} directory
 */
async function copySourceHelpers(directory) {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const pattern of manifest.files) {
    const group = /^scripts\/([a-z-]+)\/\*\.mjs$/.exec(pattern)?.[1];
    if (!group) continue;
    const source = new URL(group + '/', import.meta.url);
    const target = await privateDirectory(join(directory, group), 'CLI module');
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
      const contents = await readFile(new URL(entry.name, source));
      await writeFile(join(target, entry.name), contents, { mode: 0o600 });
    }
  }
  return manifest.version;
}

const adapter = process.argv.find((value) => setupRuntimes.includes(value)) || 'current';
const explicitProfile = process.env.OPENRELAY_CONFIG ? resolve(process.env.OPENRELAY_CONFIG) : null;
/** @param {string} raw */
function validateInstanceUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Use the HTTPS URL of your instance.');
  }
  if (!instanceAddress(url)) throw new Error('Use the HTTPS URL of your instance.');
}
async function readInteractiveConfig() {
  const dialog = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('Relay · Join your workspace');
    const url = (await dialog.question('Your instance URL: ')).trim().replace(/\/$/, '');
    // Reject unsafe destinations before the first authenticated request.
    validateInstanceUrl(url);
    // For manual installs, credentials can be injected from a password/secret manager.
    const token = process.env.OPENRELAY_TOKEN;
    if (!token)
      throw new Error(
        'Provide OPENRELAY_TOKEN through your secret manager, or use the connection instructions copied from the web client.',
      );
    const read = instanceApi({ url, token });
    // Keep server-supplied error text out of the terminal, including any echoed key.
    /** @param {import('./shared/transport.mjs').RequestError} error @returns {never} */
    const failed = (error) => {
      if (error.status === 401 || error.status === 403)
        throw new Error('This access key is invalid.');
      throw new Error(
        'Could not verify the connection. Check the instance URL and retry on this device.',
      );
    };
    const { principal } = await read(ROUTES.read_me).catch(failed);
    const owner = (await read(ROUTES.list_principals).catch(failed)).items.find(
      (/** @type {{kind:string}} */ p) => p.kind === 'owner',
    );
    console.log(`Hello, ${principal.name}. Connect using the Relay CLI.`);
    return {
      url,
      token,
      principal_id: principal.id,
      owner_id: owner.id,
      token_id: createHash('sha256').update(token).digest('hex').slice(0, 32),
    };
  } finally {
    dialog.close();
  }
}

/** A misspelled option must not connect differently than requested. */
function checkJoinOptions() {
  const known = ['--from-stdin', '--manual', '--no-post', ...setupRuntimes];
  const args = process.argv.slice(2);
  if (args.includes('--invite')) args.splice(args.indexOf('--invite'), 2);
  const unknown = args.find((value) => !known.includes(value));
  if (unknown !== undefined)
    throw new Error(`Unknown join option ${unknown || '(empty)'}. See openrelay join --help.`);
}
/** @returns {Promise<JoinConfig>} */
function readJoinConfig() {
  if (process.argv.includes('--invite'))
    return invitationConfig(process.argv[process.argv.indexOf('--invite') + 1], explicitProfile);
  if (process.argv.includes('--from-stdin')) return connectionInput('join');
  return readInteractiveConfig();
}

/** @param {string} directory @param {string} instanceUrl */
async function installClientBinary(directory, instanceUrl) {
  if (process.env.OPENRELAY_BUNDLED_DIRECTORY) {
    const sourceName =
      process.env.OPENRELAY_BUNDLED_CLIENT ||
      join(process.env.OPENRELAY_BUNDLED_DIRECTORY, 'client.mjs');
    await writeFile(join(directory, 'openrelay.mjs'), await readFile(sourceName), {
      mode: 0o600,
    });
    // Bundled clients are self-contained. Only source installations need helpers.
    const clientVersion =
      typeof __OPENRELAY_CLIENT_VERSION__ === 'string'
        ? __OPENRELAY_CLIENT_VERSION__
        : await copySourceHelpers(directory);
    await writeFile(
      join(directory, 'openrelay-client.json'),
      JSON.stringify({ version: clientVersion }) + '\n',
      { mode: 0o600 },
    );
    return;
  }
  const response = await fetch(baseOf(instanceUrl) + '/openrelay.mjs', {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('Could not download the connection client.');
  const text = await response.text();
  if (text.length > 1000000) throw new Error('Downloaded file is too large.');
  await writeFile(join(directory, 'openrelay.mjs'), text, { mode: 0o600 });
}

/** @param {string} clientFile @param {string} principalId @param {NodeJS.ProcessEnv} env */
function verifyRestored(clientFile, principalId, env) {
  const verified = spawnSync(process.execPath, [clientFile, 'me'], { env, encoding: 'utf8' });
  let principal;
  try {
    principal = JSON.parse(verified.stdout).principal;
  } catch {}
  if (verified.status !== 0 || principal?.id !== principalId || principal?.kind !== 'agent')
    throw Error(
      'The restored identity could not be verified. Its configuration was preserved; no new identity was created.',
    );
}

// A restored profile is verified in place; replacing its file, key or identity is unnecessary.
/** @param {JoinProfile} config @param {JoinProfile | null} existingProfile @param {InstallTarget} target */
async function verifyOrConnect(config, existingProfile, { directory, profile, silent, env }) {
  const clientFile = join(directory, 'openrelay.mjs');
  const restored =
    existingProfile?.token === config.token && existingProfile.principal_id === config.principal_id;
  if (restored) return verifyRestored(clientFile, config.principal_id, env);
  const connected = spawnSync(
    process.execPath,
    [clientFile, 'connect', ...(silent ? ['--no-post'] : [])],
    { env, input: JSON.stringify(config), encoding: 'utf8' },
  );
  if (connected.status !== 0)
    throw Error(
      'Connection verification failed. The saved identity was preserved; check access and retry.',
    );
  await chmod(profile, 0o600);
}

/** @param {string} directory @param {string} instanceUrl */
async function resolveSkillSource(directory, instanceUrl) {
  const bundledDir = process.env.OPENRELAY_BUNDLED_DIRECTORY;
  if (!bundledDir) {
    const response = await fetch(baseOf(instanceUrl) + '/openrelay-skill.md', {
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Error('Could not download the communication skill.');
    await writeFile(join(directory, 'SKILL.md'), await response.text(), { mode: 0o600 });
  }
  const skillSource = join(bundledDir || directory, 'SKILL.md');
  // A Git install keeps the skill outside scripts/. A release bundles it beside the installer.
  return access(skillSource).then(
    () => skillSource,
    () => join(bundledDir || directory, '..', 'skills', 'openrelay', 'SKILL.md'),
  );
}

/** @typedef {{ directory:string,profile:string,silent:boolean,env:NodeJS.ProcessEnv }} InstallTarget */
/** @param {JoinProfile} config @param {InstallTarget} target */
async function finishSetup(config, { directory, profile, silent, env }) {
  const cli = process.env.OPENRELAY_EXECUTABLE || join(directory, 'openrelay.mjs');
  console.log('Connected. Your identity, client, and private profile are saved.');
  console.log('CLI executable: ' + cli);
  console.log('Identity configuration: ' + profile);
  console.log(
    'Identity durability is not established by a successful file write. Follow the skill to use a verified persistent computer or credential vault, then verify the same Agent ID after an actual environment rebuild.',
  );
  const setup = await onboard({
    profile,
    cli,
    skillSource: await resolveSkillSource(directory, config.url),
    preference: config.receiving,
    env,
    runtime: adapter,
    preserveExistingSkill: silent,
  });
  console.log('Setup: ' + JSON.stringify(setup, null, 2));
  console.log(joinGuidance(config, setup.status, !!process.env.OPENRELAY_BUNDLED_DIRECTORY));
}

/** @param {boolean} manual */
async function initialConnection(manual) {
  const initial = await readJoinConfig();
  if (manual) initial.receiving = { mode: 'manual' };
  validateInstanceUrl(initial.url);
  if (!/^agt_[A-Za-z0-9_]+$/.test(initial.principal_id)) throw new Error('Invalid agent identity.');
  if (!initial.pairing && !hasCredentials(initial))
    throw Error('A direct connection needs an access key. Copy the complete instructions.');
  return initial;
}

async function main() {
  checkJoinOptions();
  const manual = process.argv.includes('--manual');
  const silent = manual || process.argv.includes('--no-post');
  const initial = await initialConnection(manual);
  const directory = await profileDirectory(initial.principal_id);
  const profile = explicitProfile || join(directory, 'config.json');
  let unlockInvitation;
  const unlock = await takeLock(profile + '.join.lock');
  if (!unlock) throw Error('Another join is already using this profile. Wait for it to finish.');
  try {
    // Never move a saved identity back into the replaceable HOME during reinstall.
    const existingProfile = await assertProfileTarget(profile, initial);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const pairingDirectory = explicitProfile
      ? join(dirname(profile), '.openrelay-join', initial.principal_id)
      : directory;
    if (initial.pairing) {
      unlockInvitation = await takeLock(join(pairingDirectory, 'pairing.lock'));
      if (!unlockInvitation)
        throw Error('Another join is using this invitation. Wait for it to finish.');
    }
    await installClientBinary(directory, initial.url);
    const { config, redeemed } = await resolveCredentials(
      initial,
      existingProfile,
      pairingDirectory,
    );
    config.runtime = { adapter };
    const env = profileEnvironment(profile);
    const target = { directory, profile, silent, env };
    await verifyOrConnect(config, existingProfile, target);
    if (redeemed) await clearPairingProof(pairingDirectory, config.token);
    await finishSetup(config, target);
  } finally {
    try {
      await unlockInvitation?.();
    } finally {
      await unlock();
    }
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

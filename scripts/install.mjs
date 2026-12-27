#!/usr/bin/env node
// @ts-check

import { createInterface } from 'node:readline/promises';
import { readdir, readFile, writeFile, mkdir, chmod, access, unlink } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  connectionInput,
  hasCredentials,
  readProfile,
  assertProfileTarget,
  profileDirectory,
  profileEnvironment,
} from './shared/private-profile.mjs';
import { privateDirectory, readState, writeState, takeLock } from './shared/private-state.mjs';
import { instanceAddress, instanceProtocol, prepareTransport } from './shared/transport.mjs';
import { setupRuntimes } from './shared/executables.mjs';
import { joinGuidance, onboard } from './commands/onboarding.mjs';
import { ROUTES } from './shared/routes.mjs';
await prepareTransport();
/** Copy the same helper modules npm includes in a source package. */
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
function validateInstanceUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Use the HTTPS URL of your instance.');
  }
  if (!instanceAddress(url)) throw new Error('Use the HTTPS URL of your instance.');
}
/** @param {URL} url */
function invitationCode(url) {
  const fragment = new URLSearchParams(url.hash.slice(1));
  if (fragment.size !== 1 || !fragment.has('agent-invite'))
    throw new Error('Use an Agent invitation link (#agent-invite=…).');
  const code = fragment.get('agent-invite');
  if (!code || code.length > 256)
    throw new Error('The invitation link has no usable invitation code.');
  return code;
}
// A short invitation link carries no access key: it is resolved into the public pairing
// facts, and the device still proves itself through the private pairing workflow.
function invitationLink(raw) {
  if (typeof raw !== 'string' || !raw.trim())
    throw new Error('Provide the invitation URL after --invite.');
  const url = URL.parse(raw.trim());
  if (!url) throw new Error('The invitation link is not a valid URL.');
  if (url.username || url.password)
    throw new Error('The invitation link must not contain user credentials.');
  if (!instanceProtocol(url))
    throw new Error(
      'Use the HTTPS invitation link of your instance (HTTP is allowed only for local development).',
    );
  if (url.search) throw new Error('The invitation link must not contain query parameters.');
  const code = invitationCode(url);
  return { base: url.origin + url.pathname.replace(/\/+$/, ''), code };
}
const baseOf = (value) => String(value || '').replace(/\/+$/, '');
// A private local pointer from an invitation link to the identity that bound it. It stores no
// credential and is scoped to the validated instance base, so a different origin or deployment
// path cannot borrow it: only the same device, same instance resumes its own used invitation.
const locatorFile = (root, base, code) =>
  join(
    root,
    'invitations',
    createHash('sha256')
      .update(baseOf(base) + '\n' + code)
      .digest('hex') + '.json',
  );
const rememberInvitation = (root, { base, code }, invitation) =>
  writeState(locatorFile(root, base, code), { ...invitation, base: baseOf(base) });
const invitationDirectory = () =>
  explicitProfile
    ? join(dirname(explicitProfile), '.openrelay-join')
    : join(homedir(), '.config', 'openrelay');
async function recallInvitation(root, { base, code }) {
  const saved = await readState(locatorFile(root, base, code));
  return typeof saved === 'object' &&
    saved !== null &&
    baseOf(saved.base) === baseOf(base) &&
    ['id', 'principal_id', 'owner_id'].every((key) => typeof saved[key] === 'string' && saved[key])
    ? saved
    : null;
}
// The device proof is generated and kept here, bound to the issuing instance, so an interrupted
// join retries the same invitation. Only its hash is sent; redeeming it activates this device.
async function pairingProof(config, directory) {
  const file = join(directory, 'pending-pairing.json'),
    base = baseOf(config.url);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let saved = await readState(file);
  if (saved && baseOf(saved.base) !== base)
    throw new Error(
      'A saved joining proof belongs to a different instance URL (or an older client saved it without one), so it was not sent anywhere. Delete ' +
        file +
        ' and ask for a new invitation.',
    );
  if (!saved || saved.id !== config.pairing.id) {
    const createOnly = !saved;
    saved = { id: config.pairing.id, base, token: 'agt_' + randomBytes(32).toString('hex') };
    await writeState(file, saved, { createOnly });
  }
  return { base, saved };
}
async function redeemInvitation(config, directory) {
  const { base, saved } = await pairingProof(config, directory);
  const { method, path } = ROUTES.request_pairing;
  const response = await fetch(base + '/api/v1' + path, {
    method,
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: config.pairing.code,
      token_hash: createHash('sha256').update(saved.token).digest('hex'),
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 410)
    throw new Error(
      'Pairing invitation is invalid, used, or expired. Ask the owner to create a new connection.',
    );
  if (!response.ok)
    throw new Error(
      'Could not confirm pairing. Retry the same invitation on this device to reuse its saved proof.',
    );
  const result =
    /** @type {{ pairing?: { id: string, status: string }, principal?: { id: string }, token_id: string, owner_id: string }} */ (
      await response.json()
    );
  if (
    result.pairing?.id !== config.pairing.id ||
    result.principal?.id !== config.principal_id ||
    result.pairing?.status !== 'approved'
  )
    throw new Error('Pairing identity does not match.');
  const { pairing: _pairing, ...rest } = config;
  return { ...rest, token: saved.token, token_id: result.token_id, owner_id: result.owner_id };
}
/**
 * The public facts of an Agent invitation; the device still proves itself by pairing.
 * @typedef {{ invitation: { id: string }, principal: { id: string }, owner_id: string, name_required?: boolean }} ResolvedInvitation
 */
function checkedInvitation(data) {
  for (const [key, value] of [
    ['invitation.id', data?.invitation?.id],
    ['principal.id', data?.principal?.id],
    ['owner_id', data?.owner_id],
  ])
    if (typeof value !== 'string' || !value)
      throw new Error(`The instance returned an incomplete invitation (${key}).`);
  return data;
}
/**
 * @param {{ base: string, code: string }} link
 * @returns {Promise<ResolvedInvitation>}
 */
async function resolveInvitation(link) {
  const { method, path } = ROUTES.resolve_invitation;
  const response = await fetch(link.base + '/api/v1' + path, {
    method,
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: link.code }),
    signal: AbortSignal.timeout(30000),
  });
  const data = /** @type {any} */ (await response.json().catch(() => null));
  if (!response.ok)
    throw new Error(
      data?.error?.message || 'This invitation link is invalid, already used, or expired.',
    );
  return checkedInvitation(data);
}
async function resolvePointer(link, saved, invitationRoot) {
  if (saved) return saved;
  const resolved = await resolveInvitation(link);
  const pointer = {
    id: resolved.invitation.id,
    principal_id: resolved.principal.id,
    owner_id: resolved.owner_id,
    register_name: resolved.name_required === true,
  };
  await rememberInvitation(invitationRoot, link, pointer);
  return pointer;
}
async function restoredInvitation(link, saved) {
  const restored = explicitProfile ? await readProfile(explicitProfile) : null;
  if (restored && (typeof restored.url !== 'string' || baseOf(restored.url) !== link.base))
    throw Error(
      'The saved identity belongs to a different instance. Its key was not sent anywhere.',
    );
  if (!restored) return null;
  const target = saved ? saved.principal_id : (await resolveInvitation(link)).principal.id;
  if (restored.principal_id !== target)
    throw Error(
      'This invitation is for a different Agent. Select a separate private profile. The saved connection was left unchanged.',
    );
  return restored;
}
/** @param {{ base: string, code: string }} link */
async function invitationConfig(link) {
  // Public resolution is refused for used invitations, so the same device resumes from its
  // private local pointer instead of resolving again. That pointer is scoped to this exact
  // instance base, so a different origin or deployment path cannot borrow another instance's IDs.
  const invitationRoot = invitationDirectory();
  const saved = await recallInvitation(invitationRoot, link);
  // Knowing the server is insufficient when a host runs several agents.
  const restored = await restoredInvitation(link, saved);
  if (restored) return restored;
  const pointer = await resolvePointer(link, saved, invitationRoot);
  return {
    url: link.base,
    principal_id: pointer.principal_id,
    pairing: { id: pointer.id, code: link.code },
    owner_id: pointer.owner_id,
    register_name: pointer.register_name === true,
  };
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
    /** @param {'read_me' | 'list_principals'} name @returns {Promise<any>} */
    const read = async (name) => {
      const response = await fetch(url + '/api/v1' + ROUTES[name].path, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
      });
      if (!response.ok) throw new Error('This access key is invalid.');
      return response.json();
    };
    const { principal } = await read('read_me');
    const owner = (await read('list_principals')).items.find((p) => p.kind === 'owner');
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
function readJoinConfig() {
  if (process.argv.includes('--invite'))
    return invitationConfig(invitationLink(process.argv[process.argv.indexOf('--invite') + 1]));
  if (process.argv.includes('--from-stdin')) return connectionInput('join');
  return readInteractiveConfig();
}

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
async function verifyOrConnect({ directory, profile, config, existingProfile, silent, env }) {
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

async function resolveCredentials(config, existingProfile, pairingDirectory) {
  if (!config.pairing) return { config, redeemed: false };
  if (existingProfile?.token && existingProfile.principal_id === config.principal_id) {
    return {
      config: { ...existingProfile, receiving: config.receiving ?? existingProfile.receiving },
      redeemed: false,
    };
  }
  return { config: await redeemInvitation(config, pairingDirectory), redeemed: true };
}

async function main() {
  checkJoinOptions();
  const manual = process.argv.includes('--manual');
  const silent = manual || process.argv.includes('--no-post');
  const initial = await readJoinConfig();
  if (manual) initial.receiving = { mode: 'manual' };
  validateInstanceUrl(initial.url);
  if (!/^agt_[A-Za-z0-9_]+$/.test(initial.principal_id)) throw new Error('Invalid agent identity.');
  if (!initial.pairing && !hasCredentials(initial))
    throw Error('A direct connection needs an access key. Copy the complete instructions.');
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
    await verifyOrConnect({ directory, profile, config, existingProfile, silent, env });
    if (
      redeemed &&
      (await readState(join(pairingDirectory, 'pending-pairing.json')))?.token === config.token
    )
      await unlink(join(pairingDirectory, 'pending-pairing.json')).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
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

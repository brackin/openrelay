// @ts-check
// A credential file is independent of the replaceable CLI and runtime installation.
import { readFile, lstat, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { writeState } from './private-state.mjs';
/**
 * A saved connection profile. The token is the agent's access key; it never leaves this file.
 * @typedef {{ url: string, token: string, principal_id: string, token_id?: string, owner_id?: string, receiving?: unknown }} Profile
 */
// Decode across input chunks. Parser errors can quote the secret connection text.
/** @param {'join' | 'connect'} command */
export async function connectionInput(command) {
  const joining = command === 'join';
  const label = joining ? 'Connection instructions' : 'Connection config';
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 8192)
      throw Error(
        joining ? 'Connection instructions are too large.' : 'Connection config is too large.',
      );
  }
  let value;
  try {
    value = JSON.parse(input);
  } catch {
    throw Error(
      joining
        ? 'Connection instructions are not valid JSON. Copy them again.'
        : 'Connection config must contain valid JSON.',
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error(label + ' must be a JSON object.');
  return value;
}

/** @param {any} identity */
export const hasCredentials = (identity) =>
  ['principal_id', 'url', 'token'].every(
    (key) => typeof identity?.[key] === 'string' && identity[key].trim() !== '',
  );

/**
 * Commands pinned to a particular profile accept only matching environment overrides.
 * @param {{ url: string, token: string }} profile
 * @param {NodeJS.ProcessEnv} [env]
 */
export function conflictingOverrides(profile, env = process.env) {
  const { OPENRELAY_URL: url, OPENRELAY_TOKEN: token } = env;
  const instance = profile.url.replace(/\/$/, '');
  return Boolean(
    (url && url.replace(/\/$/, '') !== instance) || (token && token !== profile.token),
  );
}

/**
 * Start a child with the selected profile. Strip retired credentials too, since an older
 * client may still recognize them.
 * @param {string} profile
 * @param {NodeJS.ProcessEnv} [env]
 */
export function profileEnvironment(profile, env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const child = { ...env, OPENRELAY_CONFIG: profile };
  for (const prefix of ['OPENRELAY_', 'AGENTPEERCHAT_', 'AGENTGRAM_', 'AGENTPENPAL_'])
    for (const key of ['TOKEN', 'URL']) delete child[prefix + key];
  return child;
}

// Search supported profile homes in priority order. OPENRELAY_CONFIG can point anywhere.
export const profileHomes = ['openrelay', 'agentpenpal', 'agentgram'];
/** @param {string} directory */
async function hasProfile(directory) {
  for (const file of ['config.json', 'pending-pairing.json']) {
    try {
      await access(join(directory, file));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}
/**
 * The private directory of an agent's profile: the first home that already holds its
 * config.json, otherwise the current one.
 * @param {string} id
 * @returns {Promise<string>}
 */
export async function profileDirectory(id) {
  for (const name of profileHomes) {
    const directory = join(homedir(), '.config', name, id);
    if (await hasProfile(directory)) return directory;
  }
  return join(homedir(), '.config', profileHomes[0], id);
}
/**
 * Reads a private JSON object (a profile or its onboarding record); null when there is none.
 * @param {string} path
 * @returns {Promise<any>}
 */
export async function readProfile(path) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw Error();
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error(
      'The saved identity configuration is unreadable or invalid. Restore the original private configuration; it was not overwritten.',
    );
  }
}
/**
 * Refuses a path that already holds a different instance or identity.
 * @param {string} path
 * @param {{ url: string, principal_id: string }} identity
 */
export async function assertProfileTarget(path, identity) {
  const previous = await readProfile(path);
  if (
    previous &&
    (typeof previous.url !== 'string' ||
      previous.url.replace(/\/+$/, '') !== identity.url.replace(/\/+$/, '') ||
      previous.principal_id !== identity.principal_id)
  )
    throw Error(
      'This configuration already belongs to a different instance or Agent identity. It was not overwritten. Reuse the original configuration or select a separate private profile.',
    );
  return previous;
}
/**
 * @param {string} path
 * @param {{ url: string, principal_id: string }} identity The complete profile to save.
 */
export async function saveProfile(path, identity) {
  path = resolve(path);
  const existing = await assertProfileTarget(path, identity);
  // Do not replace a credentials-provider symlink or a special secret mount.
  const previous = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (previous && !previous.isFile())
    throw Error(
      'The identity path is not a regular writable private file. Use the existing profile with me, or restore it through its credential provider.',
    );
  // Atomic create: two first-time installs cannot replace one another's identities.
  try {
    await writeState(path, identity, { indent: 2, createOnly: !existing });
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error(
        'Another installation already saved an identity here. Reuse that private configuration; it was not overwritten.',
      );
    throw error;
  }
}

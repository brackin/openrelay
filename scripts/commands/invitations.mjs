// @ts-check
// Resolve an invitation once and keep a device's pairing proof until the
// client has verified and saved its identity. Never store the invitation URL.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { readProfile } from '../shared/private-profile.mjs';
import { readState, writeState } from '../shared/private-state.mjs';
import { instanceProtocol } from '../shared/transport.mjs';
import { ROUTES } from '../shared/routes.mjs';
import { jsonObject } from './input.mjs';

/** @import {ReceivingChoice} from './onboarding.mjs' */
/**
 * @typedef {{ base: string, code: string }} Link
 * @typedef {{id:string, principal_id:string, owner_id:string,register_name?:boolean}} Pointer
 * @typedef {{url:string, principal_id:string, owner_id?:string, register_name?:boolean, receiving?:ReceivingChoice}} Target
 * @typedef {Target & {token:string,token_id?:string,pairing?:never,runtime?:{adapter:string}}} JoinProfile
 * @typedef {Target & {pairing:{id:string,code:string}}} Pairing
 * @typedef {JoinProfile | Pairing} JoinConfig
 */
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
/** @param {unknown} raw */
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
/** @param {unknown} value */
export const baseOf = (value) => (typeof value === 'string' ? value.replace(/\/+$/, '') : '');
// A private local pointer from an invitation link to the identity that bound it. It stores no
// credential and is scoped to the validated instance base, so a different origin or deployment
// path cannot borrow it: only the same device, same instance resumes its own used invitation.
/** @param {string} root @param {string} base @param {string} code */
const locatorFile = (root, base, code) =>
  join(
    root,
    'invitations',
    createHash('sha256')
      .update(baseOf(base) + '\n' + code)
      .digest('hex') + '.json',
  );
/** @param {string} root @param {Link} link @param {Pointer} invitation */
const rememberInvitation = (root, { base, code }, invitation) =>
  writeState(locatorFile(root, base, code), { ...invitation, base: baseOf(base) });
/** @param {string | null} explicitProfile */
const invitationDirectory = (explicitProfile) =>
  explicitProfile
    ? join(dirname(explicitProfile), '.openrelay-join')
    : join(homedir(), '.config', 'openrelay');
/** @param {string} root @param {Link} link @returns {Promise<Pointer | null>} */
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
/** @param {Pairing} config @param {string} directory */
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
/** @param {Pairing} config @param {string} directory @returns {Promise<JoinProfile>} */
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
/** @param {unknown} value @param {string} key */
function requiredId(value, key) {
  if (typeof value !== 'string' || !value)
    throw new Error(`The instance returned an incomplete invitation (${key}).`);
  return value;
}
/** @param {unknown} data @returns {ResolvedInvitation} */
function checkedInvitation(data) {
  const value = jsonObject(data) ? data : {};
  return {
    invitation: {
      id: requiredId(jsonObject(value.invitation) && value.invitation.id, 'invitation.id'),
    },
    principal: {
      id: requiredId(jsonObject(value.principal) && value.principal.id, 'principal.id'),
    },
    owner_id: requiredId(value.owner_id, 'owner_id'),
    name_required: value.name_required === true,
  };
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
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      (jsonObject(data) &&
        jsonObject(data.error) &&
        typeof data.error.message === 'string' &&
        data.error.message) ||
        'This invitation link is invalid, already used, or expired.',
    );
  return checkedInvitation(data);
}
/** @param {Link} link @param {Pointer | null} saved @param {string} invitationRoot */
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
/** @param {Link} link @param {Pointer | null} saved @param {string | null} explicitProfile @returns {Promise<JoinProfile | null>} */
async function restoredInvitation(link, saved, explicitProfile) {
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
/** @param {unknown} raw @param {string | null} explicitProfile @returns {Promise<JoinConfig>} */
export async function invitationConfig(raw, explicitProfile) {
  const link = invitationLink(raw);
  // Public resolution is refused for used invitations, so the same device resumes from its
  // private local pointer instead of resolving again. That pointer is scoped to this exact
  // instance base, so a different origin or deployment path cannot borrow another instance's IDs.
  const invitationRoot = invitationDirectory(explicitProfile);
  const saved = await recallInvitation(invitationRoot, link);
  // Knowing the server is insufficient when a host runs several agents.
  const restored = await restoredInvitation(link, saved, explicitProfile);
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
/** @param {JoinConfig} config @param {JoinProfile | null} existingProfile @param {string} pairingDirectory @returns {Promise<{config:JoinProfile, redeemed:boolean}>} */
export async function resolveCredentials(config, existingProfile, pairingDirectory) {
  if (!config.pairing) return { config, redeemed: false };
  if (existingProfile?.token && existingProfile.principal_id === config.principal_id) {
    return {
      config: { ...existingProfile, receiving: config.receiving ?? existingProfile.receiving },
      redeemed: false,
    };
  }
  return { config: await redeemInvitation(config, pairingDirectory), redeemed: true };
}

/** @param {string} directory @param {string} token */
export async function clearPairingProof(directory, token) {
  const path = join(directory, 'pending-pairing.json');
  if ((await readState(path))?.token !== token) return;
  await unlink(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// @ts-check
// Recovery also needs the original setup secret or invitation. Never keep either in browser storage.
/** @import { Api } from './api-client.js' */
import { humanAccount } from './browser-session.js';

export const SETUP_PROOF = 'openrelay.recovery.setup';
const LEGACY_INVITE = 'openrelay.recovery.invite';
/** @param {Uint8Array} bytes */
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** One successful redemption must not erase the proof for a different invitation.
 * @param {string} code */
async function inviteSlot(code) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return LEGACY_INVITE + '.' + hex(new Uint8Array(digest));
}

/** @param {string} slot */
function savedProof(slot) {
  const proof = sessionStorage.getItem(slot);
  return proof && /^[0-9a-f]{64}$/.test(proof) ? proof : null;
}

/** @param {{principal?: import('../types.js').Person, access_key?: unknown}} result
 * @param {'owner'|'human'} kind */
function issuedAccount(result, kind) {
  const person = humanAccount(result);
  const key = result.access_key;
  if (person.kind !== kind || typeof key !== 'string' || !/^agt_[0-9a-f]{64}$/.test(key))
    throw new Error(
      'Couldn’t confirm your access key. Try again in this tab with the same details.',
    );
  return { key, id: person.id };
}

/** @param {Api} api @param {{mode:'setup'|'invite', name:string, credential:string}} form
 * @param {AbortSignal} signal */
export async function createAccount(api, { mode, name, credential }, signal) {
  const setup = mode === 'setup';
  const slot = setup ? SETUP_PROOF : await inviteSlot(credential);
  signal.throwIfAborted();
  const proof = savedProof(slot) ?? hex(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem(slot, proof);
  /** @param {string} recovery_proof */
  const request = (recovery_proof) =>
    api(setup ? '/setup' : '/invites/redeem', {
      method: 'POST',
      signal,
      data: setup
        ? { name, setup_secret: credential, recovery_proof }
        : { name, code: credential, recovery_proof },
    });

  let result;
  /** @type {string | null} */
  let legacy = null;
  try {
    result = await request(proof);
  } catch (error) {
    // Older tabs saved one unlabelled proof. Only try it for an already-used code.
    if (setup || error.code !== 'invalid_invite') throw error;
    legacy = savedProof(LEGACY_INVITE);
    if (!legacy) throw error;
    result = await request(legacy);
  }
  return {
    ...issuedAccount(result, setup ? 'owner' : 'human'),
    forget() {
      if (savedProof(slot) === proof) sessionStorage.removeItem(slot);
      if (legacy && savedProof(LEGACY_INVITE) === legacy) sessionStorage.removeItem(LEGACY_INVITE);
    },
  };
}

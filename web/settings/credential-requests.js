// @ts-check
// The server never replays a one-time secret. Keep the operation key, never the secret,
// until we know whether the server issued it. A committed retry tells us to revoke it.
import { issuedCredential } from '../shared/browser-session.js';
import { rejected } from '../shared/api-client.js';
import { api, state } from './settings-session.js';

/** @typedef {'/tokens' | '/invites'} Path */
/** @type {Map<string,string>} */
const pending = new Map();
const storageKey = () => 'openrelay-credential-requests:' + state.me?.id;

export function restoreRequests() {
  pending.clear();
  if (!state.me) return;
  try {
    for (const [request, key] of JSON.parse(sessionStorage.getItem(storageKey()) ?? '[]'))
      if (typeof request === 'string' && typeof key === 'string' && /^[a-f0-9-]{36}$/.test(key))
        pending.set(request, key);
  } catch {
    // In-memory retries still work if storage is unavailable.
  }
}

function persist() {
  try {
    if (pending.size) sessionStorage.setItem(storageKey(), JSON.stringify([...pending]));
    else sessionStorage.removeItem(storageKey());
  } catch {
    // No browser storage.
  }
}

/** @param {'access'|'invite'} kind @param {unknown} id @param {unknown} secret */
function issuedSecret(kind, id, secret) {
  if (typeof id === 'string' && id && issuedCredential(secret, kind)) return secret;
  const name = kind === 'access' ? 'key' : 'invitation';
  throw new Error(`Couldn’t confirm the new ${name}. Retry the same request to check it.`);
}

/** @param {Path} path @param {import('../shared/api-client.js').ApiError} error */
function issuanceError(path, error) {
  if (error.code !== 'operation_applied') return error;
  const name = path === '/tokens' ? 'key' : 'invitation';
  return new Error(
    `The ${name} was created but can’t be shown again. Revoke the unused ${name} in Workspace before creating another.`,
  );
}

/** @param {Path} path @param {{principal_id?:string,label?:string}} data */
export async function issueCredential(path, data) {
  const { epoch } = state;
  const request = JSON.stringify([path, data]);
  const key = pending.get(request) ?? crypto.randomUUID();
  pending.set(request, key);
  persist();
  function forget() {
    if (epoch !== state.epoch || pending.get(request) !== key) return;
    pending.delete(request);
    persist();
  }
  try {
    const { token, invite } = await api(path, { method: 'POST', key, data });
    const secret =
      path === '/tokens'
        ? issuedSecret('access', token?.id, token?.token)
        : issuedSecret('invite', invite?.id, invite?.code);
    forget();
    return secret;
  } catch (error) {
    if (rejected(error)) forget();
    throw issuanceError(path, error);
  }
}

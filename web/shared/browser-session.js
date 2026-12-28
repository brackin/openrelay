// @ts-check
// A key exchange and the session restored from the browser cookie must identify the same person.
/** @import { Person } from '../types.js' */
/** @import { Api } from './api-client.js' */

/** Only newly minted credentials use this format. Keep accepting existing keys for sign-in.
 * @param {unknown} secret @param {'access' | 'invite'} kind @returns {secret is string} */
export function issuedCredential(secret, kind) {
  const pattern = kind === 'access' ? /^agt_[0-9a-f]{64}$/ : /^agi_[0-9a-f]{64}$/;
  return typeof secret === 'string' && pattern.test(secret);
}

/** @param {{principal?: Person}} result @param {string} [expected] */
export function humanAccount({ principal }, expected) {
  if (
    !principal ||
    (principal.kind !== 'owner' && principal.kind !== 'human') ||
    typeof principal.id !== 'string' ||
    !principal.id.trim() ||
    typeof principal.name !== 'string' ||
    !principal.name.trim()
  )
    throw new Error(
      'Couldn’t confirm a human account. Sign in again. Agents connect through the CLI or MCP.',
    );
  if (expected && principal.id !== expected)
    throw new Error(
      'The active account changed during sign-in. Check your account and sign in again.',
    );
  return principal;
}

/** @param {Api} api @param {string} key @param {{signal: AbortSignal, expected?: string}} options */
export async function exchangeKey(api, key, { signal, expected }) {
  const result = await api('/session', { method: 'POST', data: { access_key: key }, signal });
  return humanAccount(result, expected).id;
}

/** Check before the server renews a cookie, and again before rendering the returned identity.
 * @param {Api} api @param {AbortSignal} signal @param {string} [expected] */
export async function restoreAccount(api, signal, expected) {
  const result = await api('/me', { signal, expectedPrincipal: expected });
  return humanAccount(result, expected);
}

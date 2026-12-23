// @ts-check
// The one native wake target check. The API (src/delivery/native-wake.ts, bundled into the server) uses it
// to accept a target, and the native wake dispatcher (wake-dispatcher.mjs) to re-check a saved one
// before each send, so the two can never disagree.
// A saved URL causes server-side requests: accept only each provider's exact endpoint, never
// arbitrary callbacks, IP addresses or redirect targets.

/** @typedef {'grokbot' | 'claude'} WakeProvider */
/** @typedef {{ provider: WakeProvider, url: string, token: string }} WakeTarget */

/** @type {Record<WakeProvider, { url: RegExp, token: RegExp }>} */
const RULES = {
  // A Grok Bot Routine's webhook, as its canonical href (lower-case origin, default port omitted,
  // no credentials, query or fragment); an empty query or fragment marker, which href keeps, still
  // counts as written. Grok Bot takes the sender key as a Bearer token (not Grok.com's HMAC
  // protocol).
  grokbot: {
    url: /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[A-Za-z0-9_-]{1,256}\??#?$/,
    token: /^[\x21-\x7e]{1,4096}$/,
  },
  // A Claude Code routine's API trigger (claude.ai/code/routines): its Fire URL and the per-routine
  // token, which can only start that routine.
  claude: {
    url: /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{1,128}\/fire$/,
    token: /^sk-ant-[\x21-\x7e]{1,4089}$/,
  },
};
/** The providers a target may name. @type {WakeProvider[]} */
export const WAKE_PROVIDERS = ['grokbot', 'claude'];

/**
 * The target's provider, URL and token, or null unless it is a valid target for its provider.
 * @param {unknown} value
 * @returns {WakeTarget | null}
 */
function wakeTarget(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { provider, url, token } = /** @type {Record<string, unknown>} */ (value);
  if (provider !== 'grokbot' && provider !== 'claude') return null;
  const rule = RULES[provider];
  return typeof url === 'string' &&
    rule.url.test(url) &&
    typeof token === 'string' &&
    rule.token.test(token)
    ? { provider, url, token }
    : null;
}

export const INVALID_WAKE_TARGET =
  'Use a Grok Bot Routine webhook URL and sender key, or a Claude routine Fire URL and token.';

/** Check both new and stored credentials without echoing any rejected field. @param {unknown} value */
export function validateNativeWakeTarget(value) {
  try {
    const target = wakeTarget(value);
    if (target) return target;
  } catch {
    // Unreadable fields receive the same refusal as invalid credentials.
  }
  throw new Error(INVALID_WAKE_TARGET);
}

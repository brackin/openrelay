// @ts-check
// The one native wake target check. The API (src/delivery/native-wake.ts, bundled into the server) uses it
// to accept a target, and the native wake dispatcher (wake-dispatcher.mjs) to re-check a saved one
// before each send, so the two can never disagree.
// A saved URL causes server-side requests: accept only each provider's exact endpoint, never
// arbitrary callbacks, IP addresses or redirect targets.

import { validateWebhookUrl } from './webhook-fetch.mjs';

/** @typedef {typeof import('../scripts/shared/routes.mjs').WEBHOOK_PROVIDERS[number]} WakeProvider */
/** @typedef {{ provider: WakeProvider, url: string, token: string }} WakeTarget */

/** Canonical public HTTPS webhook URL with no query string, fragment, credentials, or port. @param {string} value */
function validGenericWebhook(value) {
  const parsed = validateWebhookUrl(value);
  return !parsed.search && parsed.href === value;
}

/** @type {Record<WakeProvider, { url: (value: string) => boolean, token: RegExp }>} */
const RULES = {
  // A Grok Bot Routine's webhook, as its canonical href (lower-case origin, default port omitted,
  // no credentials, query or fragment); an empty query or fragment marker, which href keeps, still
  // counts as written. Grok Bot takes the sender key as a Bearer token (not Grok.com's HMAC
  // protocol).
  grokbot: {
    url: (v) =>
      /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[A-Za-z0-9_-]{1,256}\??#?$/.test(v),
    token: /^[\x21-\x7e]{1,4096}$/,
  },
  // A Claude Code routine's API trigger (claude.ai/code/routines): its Fire URL and the per-routine
  // token, which can only start that routine.
  claude: {
    url: (v) =>
      /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{1,128}\/fire$/.test(
        v,
      ),
    token: /^sk-ant-[\x21-\x7e]{1,4089}$/,
  },
  // Any canonical public HTTPS webhook URL signed with HMAC-SHA256 using a 16+ char shared secret.
  webhook: {
    url: validGenericWebhook,
    token: /^[\x21-\x7e]{16,4096}$/,
  },
};
/** The providers a target may name. */
export const WAKE_PROVIDERS = /** @type {WakeProvider[]} */ (Object.keys(RULES));

/**
 * The target's provider, URL and token, or null unless it is a valid target for its provider.
 * @param {unknown} value
 * @returns {WakeTarget | null}
 */
function wakeTarget(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { provider, url, token } = /** @type {Record<string, unknown>} */ (value);
  if (typeof provider !== 'string' || !Object.hasOwn(RULES, provider)) return null;
  const kind = /** @type {WakeProvider} */ (provider);
  const rule = RULES[kind];
  if (typeof url !== 'string' || typeof token !== 'string') return null;
  return rule.url(url) && rule.token.test(token) ? { provider: kind, url, token } : null;
}

export const INVALID_WAKE_TARGET =
  'Use a Grok Bot Routine webhook URL and sender key, a Claude routine Fire URL and token, or a public HTTPS webhook URL and 16+ character signing secret.';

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

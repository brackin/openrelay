// Wake webhook compatibility: native wake target validation and the legacy status envelope.
import type { z } from 'zod/v4';
import type { WakeWebhookStatus as WebhookSchema } from '../status-schemas';
import { WEBHOOK_STATES } from '../../scripts/client-routes.mjs';
import { literal } from '../db';
import { wakeTarget, type WakeTarget } from '../../server/wake-target.mjs';

const timestamp = (value: unknown) => (typeof value === 'string' ? value : null);
const knownState = literal(...WEBHOOK_STATES);
export type WakeWebhookStatus = z.infer<typeof WebhookSchema>;

// Installed clients read this webhook envelope. Translate native observations
// only; the native queue remains the sole store and dispatcher.
export function nativeWebhookStatus(value: Record<string, unknown>): WakeWebhookStatus | null {
  // The native wake service reports both flags as booleans.
  // A failed configuration read has no trustworthy state or delivery evidence.
  if (value.load_error === true) value = {};
  else if (value.configured !== true) return null;
  const state = value.state === 'rate_limited' ? 'retrying' : value.state;
  return {
    provider: value.provider === 'claude' ? 'claude' : 'grokbot',
    state: knownState(state) ? state : 'unknown',
    attempts: typeof value.attempts === 'number' ? value.attempts : 0,
    last_attempt_at: timestamp(value.last_attempt_at),
    last_accepted_at: timestamp(value.last_accepted_at),
    next_attempt_at: timestamp(value.next_attempt_at),
    last_http_status: typeof value.last_http_status === 'number' ? value.last_http_status : null,
  };
}

// A saved URL can cause server-side requests: wakeTarget() (shared with the native wake
// dispatcher) accepts only each provider's exact endpoint and a key.
export function privateWebhookTarget(value: unknown): WakeTarget {
  const target = wakeTarget(value);
  if (target) return target;
  throw Error(
    'Use a Grok Bot Routine webhook URL and sender key, or a Claude routine Fire URL and token.',
  );
}

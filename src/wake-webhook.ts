// Wake webhook compatibility: native wake target validation and the legacy status envelope.
import { literal } from './db';
import { wakeTarget, type WakeProvider, type WakeTarget } from '../server/wake-target.mjs';

const states = [
  'ready',
  'queued',
  'sending',
  'retrying',
  'accepted',
  'idle',
  'failed',
  'invalid',
  'unsupported',
  'disabled',
] as const;
const knownState = literal(...states);
type State = (typeof states)[number] | 'unknown';
export interface WakeWebhookStatus {
  provider: WakeProvider;
  state: State;
  attempts: number;
  last_attempt_at: string | null;
  last_accepted_at: string | null;
  next_attempt_at: string | null;
  last_http_status: number | null;
}
const empty = (state: State): WakeWebhookStatus => ({
  provider: 'grokbot',
  state,
  attempts: 0,
  last_attempt_at: null,
  last_accepted_at: null,
  next_attempt_at: null,
  last_http_status: null,
});

const providerOf = (value: unknown): WakeProvider => (value === 'claude' ? 'claude' : 'grokbot');

// Installed clients read this webhook envelope. Translate native observations
// only; the native queue remains the sole store and dispatcher.
export function nativeWebhookStatus(value: Record<string, unknown>): WakeWebhookStatus | null {
  // The native wake service reports both flags as booleans.
  if (value.load_error === true) return empty('unknown');
  if (value.configured !== true) return null;
  const state = value.state === 'rate_limited' ? 'retrying' : value.state;
  return {
    provider: providerOf(value.provider),
    state: knownState(state) ? state : 'unknown',
    attempts: typeof value.attempts === 'number' ? value.attempts : 0,
    last_attempt_at: typeof value.last_attempt_at === 'string' ? value.last_attempt_at : null,
    last_accepted_at: typeof value.last_accepted_at === 'string' ? value.last_accepted_at : null,
    next_attempt_at: typeof value.next_attempt_at === 'string' ? value.next_attempt_at : null,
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

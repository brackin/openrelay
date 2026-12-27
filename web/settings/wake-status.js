// @ts-check
// Shared presentation only. Wake configuration and retries belong in Settings.
/** @import { Agent, EventWakeStatus, NativeWakeStatus } from '../types.js' */
/**
 * The receiving list can carry either an observed status or a failed lookup.
 * @typedef {EventWakeStatus['subscriptions'][number]} Subscription
 * @typedef {Partial<EventWakeStatus & Omit<NativeWakeStatus,'state'>> & {load_error?:boolean, state?:string}} Wake
 */
/** @param {Wake|null|undefined} value */
export const pendingWake = (value) =>
  Math.max(0, Number(value?.pending_wake_count ?? value?.pending_count) || 0);
/** @param {Subscription} value */
export const subscriptionActive = (value) =>
  value?.active !== false &&
  !['expired', 'revoked', 'disabled', 'disconnected'].includes(value?.state);

/** With messages waiting, the first entry state found, in this order, names the status. @type {[string[], string][]} */
const pendingLabels = [
  [['failed', 'invalid', 'expired', 'revoked', 'disabled'], 'Needs attention'],
  [['accepted'], 'Request accepted — waiting for agent'],
  [['retrying', 'rate_limited'], 'Retrying delivery'],
  [['queued', 'sending'], 'Inbox check queued'],
];

/** @param {Wake} value */
function disconnectedLabel(value) {
  return pendingWake(value) &&
    value.subscriptions?.some((entry) => ['expired', 'revoked'].includes(entry.state))
    ? 'Needs attention'
    : 'Not connected';
}

/** @param {Wake|null|undefined} value */
export function wakeSummary(value) {
  if (!value || value.load_error) return 'Status unavailable';
  if (value.supported === false) return 'Unavailable on this server';
  if (!value.configured) return disconnectedLabel(value);
  const entries = Array.isArray(value.subscriptions)
    ? value.subscriptions.filter(subscriptionActive)
    : [value];
  if (!pendingWake(value)) return 'Connected';
  if (entries.some((entry) => entry.stalled)) return 'Needs attention';
  return (
    pendingLabels.find(([states]) =>
      entries.some((entry) => states.includes(entry.state ?? '')),
    )?.[1] ?? 'Connected'
  );
}

/**
 * @typedef {{ label: string, text: string, configured: boolean, uncertain: boolean,
 *   attention: boolean }} WakeConnection
 * @typedef {'unknown' | 'attention' | 'connected' | 'waiting'} WakeState
 */
/**
 * An agent's wake-up connections in GET /agents/receiving, Routine then MCP Events, and their
 * overall state, most severe first: 'unknown' when a status failed to load, 'attention', then
 * 'connected' when one is set up, else 'waiting' for the agent's next check. The one source for
 * the Settings card (agentWakeSummary) and connection diagnostics (receivingConnections), which
 * only word it differently. The notification envelope is not read: the server has no live
 * connection and always reports it unsupported or disabled.
 * @param {Pick<Agent,'native_wake'|'event_wake'|'event_stream'>} receiving @returns {{ state: WakeState, connections: WakeConnection[] }}
 */
export function agentWake(receiving) {
  /** @type {[string, Wake|null|undefined][]} */
  const wakes = [
    ['Routine', receiving.native_wake],
    ['MCP Events', receiving.event_wake],
  ];
  const connections = wakes.flatMap(([label, value]) => {
    if (!value) return [];
    const text = wakeSummary(value);
    return {
      label,
      text,
      configured: !!value.configured,
      uncertain: !!value.load_error,
      attention: text === 'Needs attention',
    };
  });
  if (receiving.event_stream?.connected) {
    connections.push({
      label: 'Live stream',
      text: 'Connected',
      configured: true,
      uncertain: false,
      attention: false,
    });
  }
  /** @param {'uncertain' | 'attention' | 'configured'} flag */
  const any = (flag) => connections.some((connection) => connection[flag]);
  /** @type {WakeState} */
  const state = any('uncertain')
    ? 'unknown'
    : any('attention')
      ? 'attention'
      : any('configured')
        ? 'connected'
        : 'waiting';
  return { state, connections };
}

const cardTexts = {
  unknown: 'Message notification status unavailable',
  attention: 'Message notifications need attention',
  waiting: 'Messages wait for the next check',
};
/** The Settings card's line: the overall state, or the first set-up connection's own status.
 * @param {ReturnType<typeof agentWake> | undefined} wake */
export function agentWakeSummary(wake) {
  if (!wake) return cardTexts.unknown;
  const { state, connections } = wake;
  if (state !== 'connected') return cardTexts[state];
  const notable = connections.find((value) => value.configured && value.text !== 'Connected');
  return notable ? 'Notifications: ' + notable.text : 'Receives message notifications';
}

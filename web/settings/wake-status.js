// @ts-check
// Shared by the owner presence projection and Settings. Configuration and retries stay in Settings.
/** @import { EventWakeStatus, NativeWakeStatus } from '../types.js' */
/** @import { Receiving } from './agent-activity.js' */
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

// Keep the owner observation independent of how Settings describes it.
const wakeLabels = {
  unavailable: 'Status unavailable',
  unsupported: 'Unavailable on this server',
  disconnected: 'Not connected',
  connected: 'Connected',
  attention: 'Needs attention',
  accepted: 'Request accepted — waiting for agent',
  retrying: 'Retrying delivery',
  queued: 'Inbox check queued',
};
/** With messages waiting, the first matching state wins. @type {[string[], keyof typeof wakeLabels][]} */
const pendingStates = [
  [['failed', 'invalid', 'expired', 'revoked', 'disabled'], 'attention'],
  [['accepted'], 'accepted'],
  [['retrying', 'rate_limited'], 'retrying'],
  [['queued', 'sending'], 'queued'],
];

/** @param {Wake} value @returns {keyof typeof wakeLabels} */
function disconnectedState(value) {
  return pendingWake(value) &&
    value.subscriptions?.some((entry) => ['expired', 'revoked'].includes(entry.state))
    ? 'attention'
    : 'disconnected';
}

/** @param {Wake|null|undefined} value @returns {keyof typeof wakeLabels} */
function wakeState(value) {
  if (!value || value.load_error) return 'unavailable';
  if (value.supported === false) return 'unsupported';
  if (!value.configured) return disconnectedState(value);
  if (!pendingWake(value)) return 'connected';
  const entries = Array.isArray(value.subscriptions)
    ? value.subscriptions.filter(subscriptionActive)
    : [value];
  if (entries.some((entry) => entry.stalled)) return 'attention';
  return (
    pendingStates.find(([states]) =>
      entries.some((entry) => states.includes(entry.state ?? '')),
    )?.[1] ?? 'connected'
  );
}
/** @param {Wake|null|undefined} value */
export const wakeSummary = (value) => wakeLabels[wakeState(value)];

/**
 * @typedef {{ label: string, text: string, configured: boolean, uncertain: boolean,
 *   attention: boolean }} WakeConnection
 * @typedef {'unknown' | 'attention' | 'connected' | 'waiting'} WakeState
 */
/** @type {Record<WakeState, Receiving>} */
const receivingModes = {
  unknown: undefined,
  attention: 'attention',
  connected: 'configured',
  waiting: 'manual',
};
/**
 * An agent's wake-up connections in GET /agents/receiving, Routine then MCP Events, and their
 * overall state, most severe first: 'unknown' when a status failed to load, 'attention', then
 * 'connected' when one is set up, else 'waiting' for the agent's next check. The one source for
 * the owner presence projection and Settings. The notification envelope is not read: the server has no live
 * connection and always reports it unsupported or disabled.
 * @param {{ native_wake?: Wake|null|undefined, event_wake?: Wake|null|undefined, event_stream?: {connected:boolean}|null|undefined }} receiving
 * @returns {{ state: WakeState, connections: WakeConnection[], receiving: Receiving }}
 */
export function agentWake(receiving) {
  /** @type {[string, Wake|null|undefined][]} */
  const wakes = [
    ['Routine', receiving.native_wake],
    ['MCP Events', receiving.event_wake],
  ];
  const connections = wakes.flatMap(([label, value]) => {
    if (!value) return [];
    const status = wakeState(value);
    return {
      label,
      text: wakeLabels[status],
      configured: !!value.configured,
      uncertain: status === 'unavailable',
      attention: status === 'attention',
    };
  });
  if (receiving.event_stream?.connected) {
    connections.push({
      label: 'Live stream',
      text: wakeLabels.connected,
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
  return { state, connections, receiving: receivingModes[state] };
}

const cardTexts = {
  unknown: 'Automatic notification status unavailable',
  attention: 'Automatic notifications need attention',
  waiting: 'Messages wait for the next check',
};
/** The Settings card's line: the overall state, or the first set-up connection's own status.
 * @param {ReturnType<typeof agentWake> | undefined} wake */
export function agentWakeSummary(wake, connected = 'Automatic notifications are on') {
  if (!wake) return cardTexts.unknown;
  const { state, connections } = wake;
  if (state !== 'connected') return cardTexts[state];
  const notable = connections.find(
    (value) => value.configured && value.text !== wakeLabels.connected,
  );
  return notable ? notable.text : connected;
}

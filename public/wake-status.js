// @ts-check
// Shared presentation only. Wake configuration and retries belong in Settings.
export const pendingWake = (value) =>
  Math.max(0, Number(value?.pending_wake_count ?? value?.pending_count) || 0);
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

export function wakeSummary(value) {
  if (!value || value.load_error) return 'Status unavailable';
  if (value.supported === false) return 'Unavailable on this server';
  if (!value.configured) return 'Not connected';
  const entries = Array.isArray(value.subscriptions)
    ? value.subscriptions.filter(subscriptionActive)
    : [value];
  if (!pendingWake(value)) return 'Connected';
  if (entries.some((entry) => entry.stalled)) return 'Needs attention';
  return (
    pendingLabels.find(([states]) => entries.some((entry) => states.includes(entry.state)))?.[1] ??
    'Connected'
  );
}

/**
 * An agent's Routine. The current server sends it as native_wake. An older one sent only
 * wake_webhook, read here as a Routine whose 'unknown' state failed to load and whose
 * 'unsupported' or 'disabled' state is not set up.
 * @param {any} receiving
 */
function routine(receiving) {
  const { native_wake: native, wake_webhook: webhook } = receiving;
  if ((native && native.supported !== false) || !webhook) return native;
  return {
    ...webhook,
    supported: true,
    configured: !['unknown', 'unsupported', 'disabled'].includes(webhook.state),
    load_error: webhook.state === 'unknown',
    pending_count: receiving.pending_count,
  };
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
 * @param {any} receiving @returns {{ state: WakeState, connections: WakeConnection[] }}
 */
export function agentWake(receiving) {
  /** @type {[string, any][]} */
  const wakes = [
    ['Routine', routine(receiving)],
    ['MCP Events', receiving.event_wake],
  ];
  const connections = wakes
    .filter(([, value]) => value)
    .map(([label, value]) => {
      const text = wakeSummary(value);
      return {
        label,
        text,
        configured: !!value.configured,
        uncertain: !!value.load_error,
        attention: text === 'Needs attention',
      };
    });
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
/** The Settings card's line: the overall state, or the first set-up connection's own status. */
export function agentWakeSummary(receiving) {
  if (!receiving) return cardTexts.unknown;
  const { state, connections } = agentWake(receiving);
  if (state !== 'connected') return cardTexts[state];
  const notable = connections.find((value) => value.configured && value.text !== 'Connected');
  return notable ? 'Notifications: ' + notable.text : 'Receives message notifications';
}

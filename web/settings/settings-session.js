// @ts-check
// The Settings page has one signed-in identity and one receiving snapshot.
// Invitation secrets, pending requests and profile edits stay in the respective dialogs.
import { createApiClient } from '../shared/api-client.js';
import { say } from './settings-content.js';
import { $ } from '../shared/dom.js';
import { agentWake, agentWakeSummary } from './wake-status.js';
import { receivingLabel } from './agent-activity.js';
import { ago } from '../shared/time.js';
/**
 * @typedef {import('../types.js').Person & { active: number, description?: string }} Principal
 * @typedef {import('../types.js').Agent} Agent
 */
/**
 * @typedef {{ me: Principal | null,
 *   agents: Agent[], observedAt: number, statusLoaded: boolean, refreshRequest: symbol | null, mutationBusy: boolean,
 *   epoch: number, errorScope: string }} State
 * @type {State}
 */
export const state = {
  me: null,
  agents: [],
  observedAt: 0,
  statusLoaded: false,
  refreshRequest: null,
  mutationBusy: false,
  epoch: 0,
  errorScope: '',
};
export const isOwner = () => state.me?.kind === 'owner';
/** @param {string} value */
export function dateText(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : '';
}
export const api = createApiClient({
  principal: () => state.me?.id,
  networkError: 'Couldn’t reach the app. Check your connection and try again.',
  responseError: 'The app returned an unexpected response. Please try again.',
});
export function setError(message = '', scope = 'action') {
  state.errorScope = message ? scope : '';
  $('#page-error').hidden = !message;
  $('#page-error-text').textContent = message;
  say($('#connect-error'), message);
}
/** @param {Agent} a @param {Agent} b */
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
// Keep the list, expanded diagnostics and setup picker in the same order.
export const agentsByName = () => state.agents.toSorted(byName);
// Credentials, receiving method and actual inbox checks are independent observations.
/** @param {Agent} agent
 * @returns {{label:string, help:string, wake?: ReturnType<typeof agentWake>}} */
export function agentStatus(agent, loaded = state.statusLoaded) {
  const connected = agent.connection_state === 'connected';
  if (!loaded)
    return { label: 'Status unavailable', help: 'Refresh Settings to check the connection.' };
  if (agent.archived_at)
    return { label: 'Archived', help: 'Hidden from active lists. Past messages are kept.' };
  if (!connected) {
    if (agent.connection_state === 'disabled')
      return { label: 'Disabled', help: 'Enable this agent under Advanced, then reconnect it.' };
    if (agent.connection_state === 'invited')
      return {
        label: 'Setup not finished',
        help: 'Waiting for the agent to accept its invitation.',
      };
    return { label: 'Not connected', help: 'Reconnect this agent using its existing identity.' };
  }
  const wake = agentWake(agent);
  const status = { label: receivingLabel(wake.receiving), wake };
  if (wake.state === 'unknown')
    return {
      ...status,
      help: 'Open Automatic notifications to check the connection again.',
    };
  if (wake.state === 'attention')
    return {
      ...status,
      help: 'A notification failed or stalled. The agent may be missing messages.',
    };
  if (wake.state === 'waiting')
    return {
      ...status,
      help: 'Ask the agent to check Relay in its own app.',
    };
  const methods = wake.connections
    .filter((c) => c.configured)
    .map((c) => c.label)
    .join(' and ');
  return {
    ...status,
    help: methods + ' · ' + agentWakeSummary(wake) + '. The agent host must be running to reply.',
  };
}
/** @param {Agent} agent */
export function activity(agent) {
  if (!state.statusLoaded) return 'Refresh to check activity';
  const when = ago(agent.last_checked_at, state.observedAt);
  if (when) return 'Checked ' + when;
  // Reading one test topic doesn't scan the inbox. Show actual sending activity.
  const sent = ago(agent.last_sent_at, state.observedAt);
  return sent ? 'Sent ' + sent : 'Waiting for first inbox check';
}

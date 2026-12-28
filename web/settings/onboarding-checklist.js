// @ts-check
// Server-observed connection progress, loopback OAuth mismatch detection,
// and host-specific connection steps for the unified Connect Agent dialog.
/** @import { Agent } from './settings-session.js' */
import { state, activity, agentStatus } from './settings-session.js';
import { $, el, setText, reconcileChildren } from '../shared/dom.js';
import { isHostedMcp, supportsAutoWake, supportsMcpAddon } from './agent-hosts.js';

/** Syncs automatic-reply and local-MCP checkboxes when the chosen host changes. @param {string} host */
export function syncNewAgentOptions(host) {
  // A host switch can happen after the form is hidden. Preserve the owner's
  // choices when switching back and apply only options the current host supports.
  $('#auto-wake-option').hidden = !supportsAutoWake(host);
  $('#with-mcp-option').hidden = !supportsMcpAddon(host);
}

/** Reads optional up-front Role & Voice inputs from #new-agent-form. */
export function readNewAgentGuidance() {
  const instructions = $('textarea#new-agent-role').value.trim();
  const voice = $('textarea#new-agent-voice').value.trim();
  return {
    ...(instructions ? { instructions } : {}),
    ...(voice ? { voice } : {}),
  };
}

/** Resets #new-agent-form text fields and options. */
export function resetNewAgentFields() {
  $('input#agent-name').value = '';
  $('textarea#new-agent-role').value = '';
  $('textarea#new-agent-voice').value = '';
  $('details#new-agent-guidance').open = false;
}

/** Exact per-host setup steps shown above the /mcp address copy box. @param {string} host */
export function hostedMcpSteps(host) {
  if (host === 'chatgpt')
    return [
      'In ChatGPT, open Plugins → + → Add custom MCP server (use Plugins, not local Codex settings).',
      'Paste the address below and choose Create as a plugin.',
      'Approve access in this browser — you can set Role & Voice when creating the agent.',
    ];
  if (host === 'claude')
    return [
      'In Claude, open Settings → Connectors → Add custom connector.',
      'Paste the address below and approve access in this browser.',
      'After approval, paste the setup prompt and configure a Claude Routine under Message notifications.',
    ];
  return [];
}

/** Renders host-specific numbered instructions inside #setup-address. @param {string} host */
export function renderHostSteps(host) {
  const list = $('#mcp-host-steps');
  const steps = hostedMcpSteps(host);
  list.hidden = !steps.length;
  reconcileChildren(
    list,
    steps.map((text) => el('li', '', text)),
  );
}

/** Describes why a local loopback OAuth client won't receive hosted MCP Events. @param {Agent | undefined} agent @param {string} host */
export function oauthMismatchMessage(agent, host) {
  const client = agent?.oauth_client;
  if (!client?.is_loopback || !isHostedMcp(host)) return '';
  if (host === 'chatgpt')
    return `Connected via local ${client.name} (${client.redirect_host}), not ChatGPT Plugins. MCP tools work, but MCP Events (inbox.ready) will not activate from a local client. Connect via ChatGPT → Plugins for Dot cloud events, or switch to Codex with openrelay listen for local auto-replies.`;
  return `Connected via local ${client.name} (${client.redirect_host}). Hosted MCP callbacks cannot reach a local loopback client; reconnect from the hosted app or run openrelay listen locally.`;
}

/**
 * @typedef {{host:string, connected:boolean, automatic:boolean, newDevice:boolean, invited:boolean}} Progress
 * @param {Agent | undefined} agent @param {Progress} setup
 */
function setupStatus(agent, setup) {
  if (!state.statusLoaded) return 'Status unavailable. Check progress to retry.';
  if (setup.newDevice) return 'Waiting for the new device';
  if (!agent) {
    if (setup.invited) return 'Waiting for connection';
    return state.agents.length ? '' : 'Waiting for approval';
  }
  if (agent.connection_state === 'disabled') return 'Agent disabled';
  if (!setup.connected) return 'Waiting for connection';
  return agent.name + ' connected';
}

/** @param {Agent | undefined} agent @param {Progress} setup */
function setupHelp(agent, setup) {
  if (!agent || !state.statusLoaded) return '';
  if (agent.connection_state === 'invited' && !setup.invited)
    return 'Relay is checking automatically. If you lost the prompt, replacing the invitation invalidates the previous link.';
  const status = agentStatus(agent);
  if (status.wake?.state === 'waiting') {
    return setup.automatic
      ? 'Automatic replies were requested, but the app hasn’t connected for notifications. You can test manually.'
      : status.label + ' · ' + status.help;
  }
  if (status.wake?.state === 'connected')
    return 'Notifications set up. The agent host must be running to reply.';
  return status.help;
}

/**
 * Only AgentTest can verify the exact reply. Access and instruction reads
 * are independent observations and may happen in either order.
 * @param {Agent | undefined} agent @param {Progress} setup
 */
export function renderOnboardingChecklist(agent, setup) {
  const { host, connected } = setup;
  setText($('#setup-status'), setupStatus(agent, setup));
  setText($('#setup-mode'), setupHelp(agent, setup));
  setText($('#setup-activity'), agent && connected ? activity(agent) : '');
  if (!state.statusLoaded) $('details#setup-details').open = true;
  const mismatch = $('#setup-mismatch');
  const warning = state.statusLoaded ? oauthMismatchMessage(agent, host) : '';
  setText(mismatch, warning);
  mismatch.hidden = !warning;
  const instructions = $('#setup-instructions-status');
  instructions.hidden = !connected;
  setText(
    instructions,
    agent?.last_context_at
      ? 'Instructions loaded.'
      : 'No instruction check yet. Paste the setup instructions in the agent’s app.',
  );
}

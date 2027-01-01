// @ts-check
import { setupActions } from './setup-notifications.js';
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
      'After approval, paste the setup prompt and configure a Claude Routine under Automatic notifications.',
    ];
  if (host === 'grokbot')
    return [
      'In Grok Bot, add a custom remote MCP server with the address below.',
      'Approve access in this browser — you can set Role & Voice when creating the agent.',
      'After approval, open Automatic notifications → Grok Bot Routine, create a “When a webhook fires” Routine with the copied instructions, and paste its webhook URL and sender key.',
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
 * @typedef {{host:string, connected:boolean, mode:Parameters<typeof setupActions>[2]["mode"], starting:boolean, newDevice:boolean, invited:boolean}} Progress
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
  if (!setup.connected) return 'Waiting for ' + agent.name + ' to join';
  return agent.name + ' connected';
}

/** @param {ReturnType<typeof agentStatus>} status @param {boolean} starting @param {boolean} repair */
function notificationStatus(status, starting, repair) {
  switch (status.wake?.state) {
    case 'waiting':
      if (repair)
        return 'Automatic notifications haven’t started. For now, ask the agent to check Relay.';
      return starting ? 'Waiting for automatic notifications to start…' : status.label;
    case 'connected':
      return status.label + ' while the app is running.';
    case 'attention':
      return 'Automatic notifications need attention.';
    case 'unknown':
      return 'Can’t check automatic notifications right now.';
    default:
      return status.help;
  }
}

/**
 * Only AgentTest can verify the exact reply. Access and instruction reads
 * are independent observations and may happen in either order.
 * @param {Agent | undefined} agent @param {Progress} setup
 */
export function renderOnboardingChecklist(agent, setup) {
  const { host, connected } = setup;
  setText($('#setup-status'), setupStatus(agent, setup));
  showNotifications(agent, setup);
  setText($('#setup-activity'), agent && connected ? activity(agent) : '');
  if (!state.statusLoaded) $('details#setup-details').open = true;
  const mismatch = $('#setup-mismatch');
  const warning = state.statusLoaded ? oauthMismatchMessage(agent, host) : '';
  setText(mismatch, warning);
  mismatch.hidden = !warning;
  const instructions = $('#setup-instructions-status');
  instructions.hidden = !connected;
  instructions.classList.toggle('pending', !agent?.last_context_at);
  setText(
    instructions,
    agent?.last_context_at ? 'Instructions loaded.' : 'Instructions haven’t been loaded yet.',
  );
}

/** @param {Agent|undefined} agent @param {Progress} setup @returns {ReturnType<typeof agentStatus>} */
function observedStatus(agent, setup) {
  if (!agent || !state.statusLoaded || setup.newDevice) return { label: '', help: '' };
  if (agent.connection_state === 'invited' && !setup.invited)
    return {
      label: '',
      help: 'Already pasted the prompt? Relay is checking. Getting a new prompt invalidates the previous link.',
    };
  return agentStatus(agent);
}

/** @param {Agent|undefined} agent @param {Progress} setup */
function showNotifications(agent, setup) {
  const current = setup.connected ? agent : undefined;
  const status = observedStatus(agent, setup);
  const wake = status.wake?.state ?? 'unknown';
  const { repair, schedule } = setupActions(current, wake, setup);
  setText($('#setup-mode'), schedule || notificationStatus(status, setup.starting, repair));
  $('#setup-mode').classList.toggle('needs-attention', repair);
  $('#setup-mode').classList.toggle('automatic', wake === 'connected');
  $('#setup-mode').classList.toggle(
    'pending',
    (setup.starting && wake === 'waiting') || wake === 'unknown',
  );
}

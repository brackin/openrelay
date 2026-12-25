// @ts-check
// Live 4-step server-verified onboarding checklist, loopback OAuth mismatch detection,
// and host-specific connection steps for the unified Connect Agent dialog.
/** @import { Agent } from './settings-session.js' */
import { $, el, reconcileChildren } from '../shared/dom.js';
import { agentWake } from './wake-status.js';
import { supportsAutoWake, supportsMcpAddon } from './agent-handoff.js';

const HOSTED_MCP_APPS = new Set(['chatgpt', 'claude', 'hosted']);

/** Syncs automatic-reply and local-MCP checkboxes when the chosen host changes. @param {string} host */
export function syncNewAgentOptions(host) {
  const canAuto = supportsAutoWake(host);
  const canMcp = supportsMcpAddon(host);
  $('#auto-wake-option').hidden = !canAuto;
  $('input#agent-auto-wake').checked = canAuto;
  $('#with-mcp-option').hidden = !canMcp;
  if (!canMcp) $('input#agent-with-mcp').checked = false;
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
  if (!agent || !client?.is_loopback || !HOSTED_MCP_APPS.has(host)) return '';
  if (host === 'chatgpt')
    return `Connected via local ${client.name} (${client.redirect_host}), not ChatGPT Plugins. MCP tools work, but MCP Events (inbox.ready) will not activate from a local client. Connect via ChatGPT → Plugins for Dot cloud events, or switch to Codex with openrelay listen for local auto-replies.`;
  return `Connected via local ${client.name} (${client.redirect_host}). Hosted MCP callbacks cannot reach a local loopback client; reconnect from the hosted app or run openrelay listen locally.`;
}

/** Summarizes the observed automatic-reply channel for step 3 of the checklist. @param {Agent} agent */
function wakeStepDetail(agent) {
  const wake = agentWake(agent);
  const active = wake.connections.filter((item) => item.configured && !item.attention);
  if (active.length) return { done: true, detail: active.map((item) => item.label).join(' · ') };
  if (wake.state === 'attention') return { done: false, detail: 'Needs attention' };
  return { done: false, detail: 'Waiting for listener, MCP Events, or Routine' };
}

/** Builds one row in the live onboarding checklist. @param {{ done: boolean, label: string, detail: string }} item */
function checklistRow({ done, label, detail }) {
  const row = el('li', done ? 'is-done' : 'is-pending');
  row.append(
    el('span', 'check-mark', done ? '✓' : '○', { 'aria-hidden': 'true' }),
    el('span', 'check-copy', `${label} — ${detail}`),
  );
  return row;
}

/**
 * Updates the live 4-step server-verified onboarding checklist and any OAuth mismatch warning.
 * @param {Agent | undefined} agent
 * @param {{ host: string, statusLoaded: boolean, hasPacket: boolean }} context
 */
export function renderOnboardingChecklist(agent, { host, statusLoaded, hasPacket }) {
  const list = $('#setup-checklist');
  const mismatch = $('#setup-mismatch');
  const warning = statusLoaded ? oauthMismatchMessage(agent, host) : '';
  mismatch.textContent = warning;
  mismatch.hidden = !warning;
  if (!agent || !statusLoaded || hasPacket) {
    list.hidden = true;
    reconcileChildren(list, []);
    return;
  }
  const signedIn = agent.connection_state === 'connected';
  const via = agent.oauth_client?.name ? `Connected via ${agent.oauth_client.name}` : 'Connected';
  const wake = wakeStepDetail(agent);
  const items = [
    { done: signedIn, label: 'Signed in', detail: signedIn ? via : 'Waiting for approval' },
    {
      done: Boolean(agent.last_context_at),
      label: 'Instructions loaded',
      detail: agent.last_context_at ? 'Shared policy & role read' : 'Paste the setup prompt',
    },
    { done: wake.done, label: 'Automatic replies', detail: wake.detail },
    {
      done: Boolean(agent.last_sent_at),
      label: 'Test reply',
      detail: agent.last_sent_at ? 'Reply observed' : 'Send a Test message to confirm',
    },
  ];
  list.hidden = false;
  reconcileChildren(list, items.map(checklistRow));
}

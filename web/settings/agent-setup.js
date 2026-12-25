// @ts-check
// A connection originates on the agent host, which can differ from the browser.
// Changing this selection only changes guidance. It never creates credentials.
import { $ } from '../shared/dom.js';
import { copyField } from './settings-content.js';
import { renderHostSteps } from './onboarding-checklist.js';
import { invitationHandoff } from './agent-handoff.js';
import { dateText } from './settings-session.js';

// Local MCP configurations identify a saved CLI profile. Keys stay out of the snippet.
const localApps = new Map([
  ['cursor', ['Cursor', '~/.cursor/mcp.json']],
  ['vscode', ['VS Code', 'the VS Code user MCP configuration (servers format)']],
  ['gemini', ['Gemini CLI', '~/.gemini/settings.json']],
  ['opencode', ['OpenCode', 'your OpenCode configuration file']],
  ['cline', ['Cline', 'Cline’s MCP settings JSON']],
  ['claude-desktop', ['Claude Desktop', 'claude_desktop_config.json']],
  ['codex-mcp', ['Codex', 'codex mcp add openrelay --']],
  ['claude-code-mcp', ['Claude Code', 'claude mcp add --transport stdio openrelay --']],
  ['stdio', ['your app', '']],
]);
/** @param {string} host @param {string} id */
export function localConfig(host, id) {
  const app = localApps.get(host);
  if (!app || !/^agt_[A-Za-z0-9_]+$/.test(id)) return null;
  const [name, where] = app;
  const args = ['mcp', '--profile', id],
    command = 'openrelay';
  const run = [command, ...args].join(' ');
  if (host === 'codex-mcp' || host === 'claude-code-mcp')
    return {
      name,
      guide: 'Run this in the terminal where you joined.',
      text: where + ' ' + run,
      action: 'Copy command',
    };
  if (host === 'stdio')
    return {
      name,
      guide:
        'Add a local stdio server. Set the command to openrelay and enter each following word as a separate argument.',
      text: run,
      action: 'Copy command',
    };
  const config =
    host === 'vscode'
      ? { servers: { openrelay: { type: 'stdio', command, args } } }
      : host === 'opencode'
        ? { mcp: { openrelay: { type: 'local', command: [command, ...args] } } }
        : { mcpServers: { openrelay: { command, args } } };
  return {
    name,
    guide: 'Merge this entry into ' + where + '. Keep your other servers.',
    // These argument arrays contain only fixed strings and a validated profile ID.
    text: JSON.stringify(config, null, 2).replace(/\[[^\]]+\]/g, (args) =>
      JSON.stringify(JSON.parse(args)),
    ),

    action: 'Copy configuration',
  };
}

/** @param {string} host @param {string} id @param {boolean} hasPacket */
function renderLocal(host, id, hasPacket) {
  const info = localConfig(host, id);
  const output = $('textarea#local-config');
  const next = info?.text ?? '';
  if (next !== output.value || output.dataset.host !== host) {
    output.dataset.host = host;
    output.value = next;
    $('#local-result').textContent = '';
    $('details#local-mcp-help').open = false;
    $('details#local-manual').open = !hasPacket;
  }
  $('#local-mcp').hidden = !info;
  if (!info) return;
  $('#local-heading').textContent = 'Manual setup for ' + info.name;
  $('#local-guide').textContent = info.guide + ' Restart the app and ask it to call get_context.';
  $('#copy-local').textContent = info.action;
  output.rows = Math.max(3, next.split('\n').length + 1);
}

// These handoffs use an address or saved profile. Only the invitation contains a secret.
export function wireConnectionCopies() {
  $('#copy-local').addEventListener('click', () => {
    const input = $('textarea#local-config');
    if (input.value) void copyField(input, $('#local-result'), { copied: 'Copied' });
  });
  $('input#mcp-url').value = location.origin + '/mcp';
  $('#copy-mcp').addEventListener(
    'click',
    () =>
      void copyField($('input#mcp-url'), $('#mcp-copy-result'), {
        copied: 'Copied. Paste into your app’s MCP settings.',
        fallback: 'Select and copy the connection address above.',
      }),
  );
  $('#copy-setup').addEventListener('click', () => {
    const input = $('textarea#setup-instructions');
    void copyField(input, $('#setup-copy-result'), {
      copied: 'Copied. Paste into your connected agent’s chat.',
      current: () => !$('#copy-setup').hidden,
    });
  });
}

const terminal = new Set(['claude-code', 'codex', 'hermes', 'openclaw', 'terminal', 'remote-cli']);
const hosted = new Set(['chatgpt', 'claude', 'hosted', 'remote-cli']);
const agentHosts = new Map();

/** @param {string} value */
const knownHost = (value) =>
  value && document.querySelector(`select#setup-host option[value="${CSS.escape(value)}"]`)
    ? value
    : '';

/** Saves the last connection host chosen for an agent in this browser.
 * @param {string} id @param {string} host */
export function rememberHost(id, host) {
  if (!id || !host) return;
  const key = 'openrelay-agent-host:' + id;
  agentHosts.set(key, host);
  try {
    localStorage.setItem(key, host);
  } catch {
    // Keep the choice in memory where storage is unavailable.
  }
}

/** Picks the host to preselect when opening Connect for an agent.
 * @param {{ id: string, connection_state?: string } | null} agent @param {boolean} returning */
export function initialSetupHost(agent, returning) {
  if (!agent || returning) return '';
  const key = 'openrelay-agent-host:' + agent.id;
  let stored = agentHosts.get(key) || '';
  try {
    stored = localStorage.getItem(key) || stored;
  } catch {
    // Storage unavailable; use the in-memory fallback.
  }
  return knownHost(stored) || (agent.connection_state === 'invited' ? 'terminal' : 'mcp');
}

/** Hides and clears the private invitation prompt card. */
export function clearInvitationPrompt() {
  $('#invitation').hidden = true;
  $('#open-invitation').removeAttribute('href');
  $('details#private-instructions').open = false;
  $('textarea#invitation-packet').value = '';
  $('#invitation-feedback').textContent = '';
}

/** Renders the single-use setup prompt for an invitation under the active host options.
 * @param {{ principal: { id: string, name: string }, pairing: { url: string, expires_at: string } }} invitation */
export function renderInvitationPrompt(invitation) {
  const { id, name } = invitation.principal;
  const host = $('select#setup-host').value;
  const autoWake = $('input#agent-auto-wake').checked;
  const includeMcp = $('input#agent-with-mcp').checked;
  const { href, prompt } = invitationHandoff(
    invitation.pairing.url,
    { host, id, autoWake, includeMcp },
    location.origin,
  );
  $('#invitation').hidden = false;
  $('a#open-invitation').href = href;
  $('#invitation-feedback').textContent = '';
  $('#invitation-title').textContent = `Set up ${name}`;
  $('#invitation-expiry').textContent =
    `Single use · Expires ${dateText(invitation.pairing.expires_at)}`;
  $('textarea#invitation-packet').value = prompt;
}

/** @param {string} host @param {Location | URL} address */
export function connectionPath(host, address) {
  const local = /^(?:127[.]|(?:.*[.])?localhost[.]?$|\[::1\]$|0[.]0[.]0[.]0$)/.test(
    address.hostname,
  );
  if (hosted.has(host) && (local || address.protocol !== 'https:'))
    return {
      path: 'blocked',
      help:
        host === 'chatgpt'
          ? 'Dot / ChatGPT runs in OpenAI’s cloud and can’t reach Relay on this computer. Open Relay at a public HTTPS address, or choose Codex / Claude Code for local testing.'
          : 'This agent can’t connect to Relay here. Open Relay at an HTTPS address the agent can reach, or choose an agent running on this computer.',
    };
  if (host === 'unsure')
    return {
      path: 'choose',
      help: 'Can your agent run commands here? Choose a local terminal. If it connects through a provider, choose a hosted app.',
    };
  if (!host)
    return {
      path: 'choose',
      help: 'Your agent keeps its own model, tools and instructions.',
    };
  if (localApps.has(host) || terminal.has(host))
    return {
      path: 'cli',
      help: 'One prompt connects your agent and loads its instructions. It can read past Team and Random messages.',
    };
  return {
    path: 'mcp',
    help: local
      ? 'For this computer only. Hosted apps need HTTPS.'
      : 'Paste this address into your app’s remote MCP settings.',
  };
}

/** @param {string} path @param {string} help @param {Setup} state */
function guidanceText(path, help, state) {
  if (path === 'mcp') return '';
  if (path === 'cli' && (state.selected || state.hasPacket)) return '';
  return help;
}

/**
 * @typedef {{profileId: string, selected: boolean, returning: boolean, invited: boolean, connected: boolean, hasPacket: boolean, canReplace: boolean}} Setup
 * @param {Setup} state
 */
export function showConnectionPath(state) {
  const host = $('select#setup-host').value,
    { path, help } = connectionPath(host, location),
    resume = !host && (state.selected || state.returning),
    mcp = path === 'mcp',
    cli = path === 'cli';
  renderLocal(host, state.profileId, state.hasPacket);
  renderHostSteps(mcp ? host : '');
  showChoice(host, { resume, path, connected: state.connected });
  $('#setup-guidance').textContent = guidanceText(path, help, state);
  $('#setup-hosting').hidden = path !== 'blocked';
  if (mcp) $('#mcp-reach').textContent = help;
  $('#setup-address').hidden = $('#setup-approval').hidden = !mcp;
  $('#setup-steps').classList.toggle('single', !mcp);
  $('#setup-steps').hidden = !mcp && !resume && !cli;
  showProgress(state, mcp, resume);

  showInvitation(state, cli, mcp);
  return instructionMode(host, cli);
}

/** @param {string} host @param {boolean} cli */
function instructionMode(host, cli) {
  if (!host) return 'resume';
  if (localApps.has(host)) return 'local';
  return cli ? 'cli' : 'remote';
}

/** @param {string} host */
function appName(host) {
  return (
    localApps.get(host)?.[0] ??
    document.querySelector('[data-host="' + host + '"] span')?.firstChild?.textContent
  );
}

/** @param {string} host @param {{resume:boolean, path:string, connected:boolean}} view */
function showChoice(host, { resume, path, connected }) {
  $('#setup-choice').hidden = resume;
  $('#host-picker').hidden = !!host || resume;
  const choosing = !resume && (path === 'choose' || path === 'blocked');
  const steps = document.querySelectorAll('#connect-dialog .setup-track li');
  for (const step of steps) step.removeAttribute('aria-current');
  steps[choosing ? 0 : connected ? 2 : 1].setAttribute('aria-current', 'step');
  const app = appName(host);
  $('#connect-title').textContent = resume
    ? 'Finish setup'
    : app
      ? 'Connect ' + app
      : 'Connect an agent';
}

/** @param {Setup} state @param {boolean} mcp @param {boolean} resume */
function showProgress(state, mcp, resume) {
  const { selected, connected, hasPacket } = state;
  $('#setup-finish').hidden = !(mcp || resume || selected || hasPacket);
  $('#setup-heading').hidden = $('#setup-mode').hidden = hasPacket;
  $('#setup-agent').hidden = hasPacket || $('select#setup-agent').options.length === 1;
  $('#setup-heading').textContent = connected
    ? 'Check the connection'
    : mcp
      ? 'Check for your agent'
      : 'Agent status';
  $('#setup-finish').classList.toggle('ready', connected);
  $('#copy-setup').hidden = $('#setup-preview').hidden = !connected;
  if (!connected) $('details#setup-preview').open = false;
  $('#setup-notifications').hidden = !connected;
  $('#setup-test').hidden = !connected;
  showInvitationActions(state, mcp);
}

/** @param {Setup} state @param {boolean} mcp */
function showInvitationActions({ selected, connected, invited, canReplace, hasPacket }, mcp) {
  $('#setup-replace').hidden = !canReplace || hasPacket || mcp;
  $('#setup-replace').textContent = invited ? 'Replace invitation' : 'Create invitation';
  $('#setup-manage').hidden = hasPacket || !selected || connected || canReplace;
}

/** The same invitation form serves the main terminal path and the alternative on the MCP path.
 * @param {Setup} state @param {boolean} cli @param {boolean} mcp */
function showInvitation({ selected, hasPacket }, cli, mcp) {
  const steps = $('#setup-steps'),
    alternative = $('details#advanced-connections');
  if (cli !== (alternative.nextElementSibling === steps)) {
    if (cli) steps.before(alternative);
    else steps.after(alternative);
  }
  alternative.hidden = !mcp && !(cli && (!selected || hasPacket));
  $('#setup-alternative').hidden = $('#setup-alternative-help').hidden = cli;
  $('#new-invitation').hidden = hasPacket || !$('#new-agent-form').hidden;
  if (cli) alternative.open = true;
}

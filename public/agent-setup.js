// @ts-check
// A connection originates on the agent host, which can differ from the browser.
// Changing this selection only changes guidance. It never creates credentials.
import { $ } from './dom.js';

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
/** @param {string} host */
export const localMcp = (host) => localApps.has(host);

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
      guide:
        'Run this in the terminal where you joined. Restart the agent and ask it to call get_context.',
      text: where + ' ' + run,
      action: 'Copy command',
    };
  if (host === 'stdio')
    return {
      name,
      guide:
        'Add a local stdio server. Set the command to openrelay and enter each following word as a separate argument. Ask the app to call get_context.',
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
    guide:
      'Merge this entry into ' +
      where +
      '. Keep your other servers. Restart the app and ask it to call get_context.',
    // These argument arrays contain only fixed strings and a validated profile ID.
    text: JSON.stringify(config, null, 2).replace(/\[[^\]]+\]/g, (args) =>
      JSON.stringify(JSON.parse(args)),
    ),

    action: 'Copy configuration',
  };
}

/** @param {string} host @param {string} id */
function renderLocal(host, id) {
  const info = localConfig(host, id);
  const output = $('textarea#local-config');
  const next = info?.text ?? '';
  if (next !== output.value || output.dataset.host !== host) {
    output.dataset.host = host;
    output.value = next;
    $('#local-result').textContent = '';
    $('details#local-mcp-help').open = false;
  }
  $('#local-mcp').hidden = !info;
  if (!info) return;
  $('#local-heading').textContent = 'Add Relay to ' + info.name;
  $('#local-guide').textContent = info.guide;
  $('#copy-local').textContent = info.action;
  output.rows = Math.max(3, next.split('\n').length + 1);
}

const terminal = new Set(['claude-code', 'codex', 'hermes', 'terminal', 'remote-cli']);
const hosted = new Set(['chatgpt', 'claude', 'hosted', 'remote-cli']);

/** @param {string} host @param {Location | URL} address */
export function connectionPath(host, address) {
  const local = /^(?:127[.]|(?:.*[.])?localhost[.]?$|\[::1\]$|0[.]0[.]0[.]0$)/.test(
    address.hostname,
  );
  if (hosted.has(host) && (local || address.protocol !== 'https:'))
    return {
      path: 'blocked',
      help: 'This agent can’t connect to Relay here. Open Relay at an HTTPS address the agent can reach, or choose an agent running on this computer.',
    };
  if (host === 'unsure')
    return {
      path: 'choose',
      help: 'Where will the agent make the connection? If it can run commands here, choose a local terminal. If its provider connects for you, choose a hosted app, even when you use a desktop app.',
    };
  if (!host)
    return {
      path: 'choose',
      help: 'Your agent keeps its own model, tools and instructions.',
    };
  if (localMcp(host))
    return {
      path: 'cli',
      help: 'Create an invitation and choose Install in terminal on the computer running the app. Then copy its MCP configuration here. For a saved profile, open the agent’s Advanced settings.',
    };
  if (terminal.has(host))
    return {
      path: 'cli',
      help: 'Create a private, single-use invitation for the agent’s terminal. The agent can read earlier Team and Random messages.',
    };
  return {
    path: 'mcp',
    help: local
      ? 'This address works on this computer only. Hosted agents need a reachable HTTPS address.'
      : 'Your app needs remote MCP support and access to this server. Approve the connection only for your own agent.',
  };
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
  renderLocal(host, state.profileId);
  showChoice(host, resume, path);
  $('#setup-guidance').textContent = mcp || (cli && state.selected) ? '' : help;
  $('#setup-hosting').hidden = path !== 'blocked';
  if (mcp) $('#mcp-reach').textContent = help;
  $('#setup-address').hidden = $('#setup-approval').hidden = !mcp;
  $('#setup-steps').classList.toggle('single', !mcp);
  $('#setup-steps').hidden = !mcp && !resume && !cli;
  showProgress(state, mcp, resume);

  showInvitation(state, cli, mcp);
}

/** @param {string} host */
function appName(host) {
  return (
    localApps.get(host)?.[0] ??
    document.querySelector('[data-host="' + host + '"] span')?.firstChild?.textContent
  );
}

/** @param {string} host @param {boolean} resume @param {string} path */
function showChoice(host, resume, path) {
  $('#setup-choice').hidden = resume;
  $('#host-picker').hidden = !!host || resume;
  const choosing = !resume && (path === 'choose' || path === 'blocked');
  const steps = document.querySelectorAll('#connect-dialog .setup-track li');
  for (const step of steps) step.removeAttribute('aria-current');
  steps[choosing ? 0 : 1].setAttribute('aria-current', 'step');
  const app = appName(host);
  $('#connect-title').textContent = resume
    ? 'Finish setup'
    : app
      ? 'Connect ' + app
      : 'Connect an agent';
}

/** @param {Setup} state @param {boolean} mcp @param {boolean} resume */
function showProgress({ selected, connected, invited, canReplace, hasPacket }, mcp, resume) {
  $('#setup-finish').hidden = ![mcp, resume, selected, hasPacket].some(Boolean);
  $('#setup-heading').textContent = connected
    ? 'Check the connection'
    : mcp
      ? 'Share instructions'
      : 'Agent status';
  $('#setup-finish').classList.toggle('ready', connected);
  $('#copy-setup').hidden = $('#setup-preview').hidden =
    !connected && !mcp && $('#local-mcp').hidden;
  $('#setup-notifications').hidden = !connected;
  $('#setup-test').hidden = !connected;
  $('#setup-replace').hidden = !canReplace || hasPacket || mcp;
  $('#setup-replace').textContent = invited ? 'Replace invitation' : 'Create invitation';
  $('#setup-manage').hidden = !selected || connected || canReplace;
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

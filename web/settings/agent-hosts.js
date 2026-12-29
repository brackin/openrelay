// @ts-check
// Shared by the Connect dialog, onboarding checklist and invitation commands.
// Only a fixed runtime name from this table can reach the shell.
const runtimes = new Map([
  ['codex', 'codex'],
  ['claude-code', 'claude'],
  ['hermes', 'hermes'],
  ['openclaw', 'openclaw'],
  ['opencode', 'opencode'],
]);
const mcpAddons = new Map([
  ['codex', 'codex-mcp'],
  ['claude-code', 'claude-code-mcp'],
]);

/** @param {string} host */
export const skillHost = (host) => runtimes.get(host) ?? '';
/** Supported local runtimes (openrelay listen) and Muse (wake script). @param {string} host */
export const supportsAutoWake = (host) => runtimes.has(host) || host === 'muse';
/** @param {string} host */
export const supportsMcpAddon = (host) => mcpAddons.has(host);
/** @param {string} host */
export const isHostedMcp = (host) => host === 'chatgpt' || host === 'claude' || host === 'grokbot';
/** @param {string} host */
export const supportsMcpEvents = (host) => host === 'chatgpt' || host === 'mcp';

// Local MCP configurations identify a saved CLI profile. Keys stay out of the snippet.
const localApps = new Map([
  ['opencode', { name: 'OpenCode', prefix: '' }],
  ['codex-mcp', { name: 'Codex', prefix: 'codex mcp add openrelay --' }],
  [
    'claude-code-mcp',
    { name: 'Claude Code', prefix: 'claude mcp add --transport stdio openrelay --' },
  ],
  ['stdio', { name: 'your app', prefix: '' }],
]);
/** @param {string} host */
export const localAppName = (host) => localApps.get(host)?.name;

/** @param {string} host @param {string} id */
export function localConfig(host, id, includeMcp = false) {
  if (includeMcp) host = mcpAddons.get(host) ?? host;
  const app = localApps.get(host);
  if (!app || !/^agt_[A-Za-z0-9_]+$/.test(id)) return null;
  const { name, prefix } = app;
  const command = ['openrelay', 'mcp', '--profile', id];
  if (host === 'opencode') {
    const config = { mcp: { openrelay: { type: 'local', command } } };
    return {
      name,
      guide: 'Merge this entry into your OpenCode configuration file. Keep your other servers.',
      // Keep the argument list on one line.
      text: JSON.stringify(config, null, 2).replace(/\[[^\]]+\]/, JSON.stringify(command)),
      action: 'Copy configuration',
    };
  }
  return {
    name,
    guide: prefix
      ? 'Run this in the terminal where you joined.'
      : 'Add a local stdio server. Set the command to openrelay and enter each following word as a separate argument.',
    text: (prefix ? prefix + ' ' : '') + command.join(' '),
    action: 'Copy command',
  };
}

/** @param {string} host */
const isCliHost = (host) =>
  host === 'terminal' || host === 'muse' || localApps.has(host) || runtimes.has(host);

/** @param {string} host */
function hostedBlockedHelp(host) {
  if (host === 'chatgpt')
    return 'Dot / ChatGPT needs a public HTTPS address. For a local workspace, choose Codex or Claude Code.';
  if (host === 'grokbot')
    return 'Grok Bot needs a public HTTPS address for its hosted MCP connection and Routine webhook. For a local workspace, choose Codex or Claude Code.';
  return 'This agent can’t connect to Relay here. Open Relay at an HTTPS address the agent can reach, or choose an agent running on this computer.';
}

/** @param {string} host @param {Location | URL} address */
export function connectionPath(host, address) {
  const local = /^(?:127[.]|(?:.*[.])?localhost[.]?$|\[::1\]$|0[.]0[.]0[.]0$)/.test(
    address.hostname,
  );
  if (isHostedMcp(host) && (local || address.protocol !== 'https:'))
    return { path: 'blocked', help: hostedBlockedHelp(host) };
  if (!host)
    return {
      path: 'choose',
      help: '',
    };
  if (isCliHost(host))
    return {
      path: 'cli',
      help: 'Your agent needs terminal access and can read past Team messages once connected.',
    };
  return {
    path: 'mcp',
    help: local
      ? 'For this computer only. Hosted apps need HTTPS.'
      : 'Paste this address into your app’s remote MCP settings.',
  };
}

// These are the owner's choices in this browser, never evidence of a working receiver.
// Keep the original requested runtime even if the owner browses another setup method.
const preferences = new Map();
/** @param {'host'|'auto'} field @param {string} id @param {string} [value] */
function preference(field, id, value) {
  if (!id) return '';
  const key = 'openrelay-agent-' + field + ':' + id;
  try {
    if (value === undefined) return preferences.get(key) ?? localStorage.getItem(key) ?? '';
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Reads can still succeed when writes fail (for example, exhausted quota).
    if (value !== undefined) preferences.set(key, value);
    return preferences.get(key) ?? '';
  }
  preferences.delete(key);
  return value;
}

/** @param {string} id */
export function forgetSetupPreferences(id) {
  preference('auto', id, '');
  preference('host', id, '');
}

/** @param {string} id @param {string} host */
export function rememberHost(id, host) {
  if (host) preference('host', id, host);
}

/** @param {string} id */
export function savedHost(id) {
  return preference('host', id);
}

/** @param {string} id @param {string} host @param {boolean} automatic */
export function rememberNotifications(id, host, automatic) {
  preference('auto', id, automatic ? host : 'manual');
}

/** @param {string} id */
export function notificationChoice(id) {
  const host = preference('auto', id);
  return host === 'manual' || supportsAutoWake(host) || supportsMcpEvents(host) ? host : '';
}

/** @param {{ id: string, connection_state?: string } | null} agent @param {boolean} returning */
export function initialSetupHost(agent, returning) {
  if (!agent || returning) return '';
  const stored = preference('host', agent.id);
  if (
    stored &&
    document.querySelector('select#setup-host option[value="' + CSS.escape(stored) + '"]')
  )
    return stored;
  return agent.connection_state === 'invited' ? 'terminal' : 'mcp';
}

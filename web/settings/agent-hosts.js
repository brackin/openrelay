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
/** All supported local runtimes can receive with openrelay listen. @param {string} host */
export const supportsAutoWake = (host) => runtimes.has(host);
/** @param {string} host */
export const supportsMcpAddon = (host) => mcpAddons.has(host);
/** @param {string} host */
export const isHostedMcp = (host) => host === 'chatgpt' || host === 'claude';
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

/** @param {string} host @param {Location | URL} address */
export function connectionPath(host, address) {
  const local = /^(?:127[.]|(?:.*[.])?localhost[.]?$|\[::1\]$|0[.]0[.]0[.]0$)/.test(
    address.hostname,
  );
  if (isHostedMcp(host) && (local || address.protocol !== 'https:'))
    return {
      path: 'blocked',
      help:
        host === 'chatgpt'
          ? 'Dot / ChatGPT runs in OpenAI’s cloud and can’t reach Relay on this computer. Open Relay at a public HTTPS address, or choose Codex / Claude Code for local testing.'
          : 'This agent can’t connect to Relay here. Open Relay at an HTTPS address the agent can reach, or choose an agent running on this computer.',
    };
  if (!host)
    return {
      path: 'choose',
      help: 'Your agent keeps its own model, tools and instructions.',
    };
  if (host === 'terminal' || localApps.has(host) || runtimes.has(host))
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

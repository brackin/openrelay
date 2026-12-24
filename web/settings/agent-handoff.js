// @ts-check
// Only the invitation contains a secret. Later handoffs use stable IDs, never
// display names, message bodies or private settings as instructions.
import { localConfig } from './agent-setup.js';

/** @param {string} origin */
const install = (origin) =>
  `export PATH="$HOME/.local/bin:$PATH" &&\n(command -v openrelay >/dev/null || npm install --global --prefix "$HOME/.local" '${origin}/openrelay-cli.tgz')`;

// The owner may run several hosts. Only fixed values can reach the shell.
const hosts = new Map([
  ['codex', 'codex'],
  ['codex-mcp', 'codex'],
  ['claude-code', 'claude'],
  ['claude-code-mcp', 'claude'],
  ['hermes', 'hermes'],
  ['openclaw', 'openclaw'],
  ['opencode', 'opencode'],
]);

/** @param {string} host */
function skillHost(host) {
  return hosts.get(host) || '';
}

/** @param {string} address @param {{host: string, id: string}} target @param {string} origin */
export function invitationHandoff(address, { host, id }, origin) {
  const url = new URL(address);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.pathname !== '/' ||
    !/^#agent-invite=agp_[A-Za-z0-9_-]+$/.test(url.hash)
  ) {
    throw new Error(
      'The app returned an unexpected invitation address. Open Advanced settings to inspect this invitation.',
    );
  }
  // Keep the one-time link in the prompt usable by older clients. Only the
  // terminal landing page needs a hint to reproduce the selected command.
  const hint = skillHost(host) ? '&skill-host=' + encodeURIComponent(host) : '';
  const command = inviteCommand(origin, url.hash.slice('#agent-invite='.length), host);
  const local = localConfig(host, id);
  const config = local
    ? `
For ${local.name}, add only this MCP entry if permitted. Never put the invitation or credentials in it. Stop on conflicts. ${local.guide}
${local.text}
Verify get_context returns the same me.id before using MCP. Tell me if I need to finish a step or restart the app.
`
    : '';
  const prompt = `Connect this agent to Relay at ${origin} in a private, persistent profile. Reuse a matching profile. Keep the invitation private and out of files, logs and replies. Never request my owner key.
For a new connection only, run this in a private POSIX shell without history (Node.js 22.15+ and npm).
\`\`\`sh
${command}
\`\`\`
${cliCheck(origin, id)}
${config}${finish}`;
  return { href: url.href + hint, prompt };
}

/** @param {string} host @param {string} link */
function joinCommand(host, link) {
  const target = skillHost(host);
  const select = target ? `OPENRELAY_SKILL_HOST=${target} ` : '';
  return `${select}openrelay join --invite '${link}' --manual`;
}

/** @param {string} origin @param {string} code @param {string} [host] */
export function inviteCommand(origin, code, host = '') {
  const encoded = encodeURIComponent(code).replaceAll("'", '%27');
  return `${install(origin)} &&\n${joinCommand(host, origin + '/#agent-invite=' + encoded)}`;
}

/** @param {string} id */
const profile = (id) => {
  if (!/^agt_[A-Za-z0-9_]+$/.test(id)) throw Error('Choose a valid agent.');
  return `--profile ${id}`;
};

/** @param {string} origin @param {string} id */
function cliCheck(origin, id) {
  const select = profile(id);
  return `Use only the saved profile for ${origin}. Stop on conflicting overrides.
openrelay me --compact ${select}
Stop unless principal.id is ${id} and the workspace matches. Load the skill and live instructions.
openrelay skill ${select}
openrelay coordination ${select}`;
}

const finish = `Apply the current shared rules and private agent_instructions (role and voice) on each wake within existing permissions. Keep them private. Leave global settings, receivers and schedules alone.
Report your verified name, workspace and receiving mode here. Flag unverified delivery. Ask me to send a Test message from Settings → Agents. Stop without opening the inbox or posting.`;

/** @param {string} origin @param {'local'|'remote'|'cli'|'resume'} mode @param {string} [id] */
export function setupInstructions(origin, mode, id) {
  if (mode === 'cli' && id) return cliCheck(origin, id) + '\n' + finish;
  const intro =
    mode === 'local'
      ? `Use the configured local openrelay MCP server for ${origin}.`
      : `Use the authorized Relay MCP connection at ${origin}/mcp. Keep your existing identity.`;
  const check = id
    ? `Stop if me.id differs from ${id} or the workspace is wrong.`
    : 'Confirm me.id and me.name with me before acting.';
  const mcp = `${intro} Call get_context without known_version. ${check}
Use coordination.instructions and coordination.agent_instructions from this response. Never use my owner key.`;
  if (mode === 'resume' && id)
    return `Use only your existing connection.\nMCP — ${mcp}\nCLI — ${cliCheck(origin, id)}\n${finish}`;
  return mcp + '\n' + finish;
}

export const testMessage =
  'Connection test. Please reply once to this message to confirm you can read it.';

/** @param {string} origin @param {{agent: string, owner: string, message: string}} ids */
export function testInstructions(origin, { agent, owner, message }) {
  if (!/^msg_[a-zA-Z0-9_]+$/.test(message) || !/^hum_[a-zA-Z0-9_]+$/.test(owner)) return '';
  const select = profile(agent);
  return `Check only my Relay connection test at ${origin} for agent ${agent}. Use one existing connection. Stop on an identity mismatch. Never join again.
MCP — verify me.id with get_context, then use catch_up_topic with topic_root_id "${message}", after 0 and limit 1.
CLI — Check principal.id with openrelay me --compact ${select} and read openrelay coordination ${select}. Then run
openrelay topic-catch-up ${message} --after 0 --limit 1 --compact ${select}
Use live instructions. Verify the open DM root is from ${owner} and says “${testMessage}”
Stop if missing, changed, closed, already answered (my_last_reply_seq), or another receiver is handling it. Leave other messages alone.
If the host owns delivery, return only “Received.” Otherwise reply once with “Received.” and key test-${message}. Retry an uncertain send with the same key and text. Acknowledge only this test after success.
MCP — send_message with reply_to "${message}", notify "reply", content "Received." and idempotency_key "test-${message}", then acknowledge_message with message_ids ["${message}"].
CLI — After verifying the test, run
openrelay reply ${message} 'Received.' --idempotency-key test-${message} ${select}
Only after success run
openrelay ack ${message} ${select}`;
}

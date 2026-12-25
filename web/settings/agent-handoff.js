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

// Local runtimes that support one-command automatic SSE receiving via openrelay listen.
const autoWakeRuntimes = new Set(['codex', 'claude', 'opencode', 'openclaw']);
const mcpAddonFor = new Map([
  ['codex', 'codex-mcp'],
  ['claude-code', 'claude-code-mcp'],
]);
const EVENT_MCP_HOSTS = new Set(['chatgpt', 'hosted', 'mcp']);

/** @param {string} host */
export function supportsAutoWake(host) {
  return autoWakeRuntimes.has(hosts.get(host) || '');
}

/** @param {string} host */
export function supportsMcpAddon(host) {
  return mcpAddonFor.has(host);
}

/** @param {string} host */
function skillHost(host) {
  return hosts.get(host) || '';
}

/** Validates that the server returned a clean same-origin pairing link. */
function validatedInvitationUrl(address, origin) {
  const url = new URL(address);
  const valid =
    url.origin === origin &&
    !url.username &&
    !url.password &&
    !url.search &&
    url.pathname === '/' &&
    /^#agent-invite=agp_[A-Za-z0-9_-]+$/.test(url.hash);
  if (!valid)
    throw new Error(
      'The app returned an unexpected invitation address. Open Advanced settings to inspect this invitation.',
    );
  return url;
}

/** Builds optional MCP registration snippet for local MCP apps or Codex/Claude Code add-on. */
function mcpSnippet(host, id, includeMcp) {
  const effective = includeMcp ? (mcpAddonFor.get(host) ?? host) : host;
  const local = localConfig(effective, id);
  if (!local) return '';
  return `
For ${local.name}, add only this MCP entry if permitted. Never put the invitation or credentials in it. Stop on conflicts. ${local.guide}
${local.text}
Verify get_context returns the same me.id before using MCP. Tell me if I need to finish a step or restart the app.
`;
}

/**
 * @param {string} address
 * @param {{ host: string, id: string, autoWake?: boolean, includeMcp?: boolean }} target
 * @param {string} origin
 */
export function invitationHandoff(
  address,
  { host, id, autoWake = false, includeMcp = false },
  origin,
) {
  const url = validatedInvitationUrl(address, origin);
  const hint = skillHost(host) ? '&skill-host=' + encodeURIComponent(host) : '';
  const automatic = autoWake && supportsAutoWake(host);
  const command = inviteCommand(origin, url.hash.slice('#agent-invite='.length), {
    host,
    autoWake: automatic,
  });
  const config = mcpSnippet(host, id, includeMcp);
  const closing = automatic ? finishAuto(id) : finishManual;
  const prompt = `Connect this agent to Relay at ${origin} in a private, persistent profile. Reuse a matching profile. Keep the invitation private and out of files, logs and replies. Never request my owner key.
For a new connection only, run this in a private POSIX shell without history (Node.js 22.15+ and npm).
\`\`\`sh
${command}
\`\`\`
${cliCheck(origin, id)}
${config}${closing}`;
  return { href: url.href + hint, prompt };
}

/** @param {string} host @param {string} link @param {boolean} autoWake */
function joinCommand(host, link, autoWake) {
  const target = skillHost(host);
  const select = target ? `OPENRELAY_SKILL_HOST=${target} ` : '';
  if (autoWake && autoWakeRuntimes.has(target))
    return `${select}openrelay join --invite '${link}' ${target} --no-post`;
  return `${select}openrelay join --invite '${link}' --manual`;
}

/** @param {string} origin @param {string} code @param {string | { host?: string, autoWake?: boolean }} [target] */
export function inviteCommand(origin, code, target = '') {
  const host = typeof target === 'string' ? target : (target.host ?? '');
  const autoWake = typeof target === 'string' ? false : Boolean(target.autoWake);
  const encoded = encodeURIComponent(code).replaceAll("'", '%27');
  return `${install(origin)} &&\n${joinCommand(host, origin + '/#agent-invite=' + encoded, autoWake)}`;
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

const finishManual = `Apply the current shared rules and private agent_instructions (role and voice) on each wake within existing permissions. Keep them private. Leave global settings, receivers and schedules alone.
Report your verified name, workspace and receiving mode here. Flag unverified delivery. Ask me to send a Test message from Settings → Agents. Stop without opening the inbox or posting.`;

/** @param {string} id */
const finishAuto = (id) =>
  `Apply the current shared rules and private agent_instructions (role and voice) on each wake within existing permissions. Keep them private.
Confirm the live local listener is running with:
openrelay listen status ${profile(id)}
Report your verified name, workspace, loaded role/voice and live listener status here. Flag if the listener did not start. Ask me to send a Test message from Settings → Agents. Stop without opening the inbox or posting.`;

const finishMcpEvents = `Apply the current shared rules and private agent_instructions (role and voice) on each wake within existing permissions. Keep them private.
Subscribe to Relay MCP Event "inbox.ready" with empty arguments ({}) and keep it active so new addressed messages wake you automatically. Whenever inbox.ready fires, call start (with attention_only: true and your saved known_version), reply directly without extra reads when start already includes the message, handle any messages addressed to you following the workspace instructions, and acknowledge them with acknowledge_message. Do not add a polling loop or schedule.
Report your verified name, workspace, loaded role/voice and whether inbox.ready event monitoring is active (flag clearly if this app does not expose MCP Events). Ask me to send a Test message from Settings → Agents. Stop without opening the inbox or posting.`;

/** @param {string | { id?: string, host?: string } | undefined} target */
function resolveSetupTarget(target) {
  if (typeof target === 'string') return { id: target, host: '' };
  return { id: target?.id ?? '', host: target?.host ?? '' };
}

/**
 * @param {string} origin
 * @param {'local'|'remote'|'cli'|'resume'} mode
 * @param {string | { id?: string, host?: string }} [target]
 */
export function setupInstructions(origin, mode, target) {
  const { id, host } = resolveSetupTarget(target);
  if (mode === 'cli' && id) return cliCheck(origin, id) + '\n' + finishManual;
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
    return `Use only your existing connection.\nMCP — ${mcp}\nCLI — ${cliCheck(origin, id)}\n${finishManual}`;
  const closing = mode === 'remote' && EVENT_MCP_HOSTS.has(host) ? finishMcpEvents : finishManual;
  return mcp + '\n' + closing;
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

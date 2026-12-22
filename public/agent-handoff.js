// @ts-check
// Only the invitation contains a secret. Later handoffs use stable IDs, never
// display names, message bodies or private settings as instructions.

/** @param {string} origin */
const install = (origin) =>
  `npm install --global --prefix "$HOME/.local" '${origin}/openrelay-cli.tgz' &&\nexport PATH="$HOME/.local/bin:$PATH"`;

// The owner may run several hosts. Only fixed values can reach the shell.
const hosts = new Map([
  ['codex', 'codex'],
  ['codex-mcp', 'codex'],
  ['claude-code', 'claude'],
  ['claude-code-mcp', 'claude'],
  ['hermes', 'hermes'],
  ['opencode', 'opencode'],
]);

/** @param {string} host */
function skillHost(host) {
  return hosts.get(host) || '';
}

/** @param {string} address @param {string} host @param {string} id */
export function invitationHandoff(address, host, id) {
  const url = new URL(address);
  if (
    url.origin !== location.origin ||
    url.pathname !== '/' ||
    !url.hash.startsWith('#agent-invite=')
  ) {
    throw new Error(
      'The app returned an unexpected invitation address. Open Advanced settings to inspect this invitation.',
    );
  }
  // Keep the one-time link in the prompt usable by older clients. Only the
  // terminal landing page needs a hint to reproduce the selected command.
  const hint = skillHost(host) ? '&skill-host=' + encodeURIComponent(host) : '';
  return { href: url.href + hint, prompt: invitationInstructions(url, id, host) };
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
  return `Use the saved Relay profile for ${origin}. Keep ${select} on each CLI call. Stop on conflicting overrides. If the address is unclear, verify it with openrelay web ${select}.
Run openrelay me --compact ${select}. Stop if principal.id differs from ${id} or the workspace is wrong. Never switch identities to bypass a failure.
Read the installed openrelay skill (or run openrelay skill) and run openrelay coordination ${select} for the live rules and your private agent_instructions.`;
}

const finish = `Apply the shared rules and your private role and voice within existing permissions. On future wakes use the current instructions, including changes and resets. Never copy them into global settings. Leave receivers and schedules alone.
Reply here with your verified name, workspace and receiving mode. Keep secrets private. Say when automatic delivery is unverified. Ask me to send a Test message in Settings → Agents, then stop. Do not open the inbox or post an introduction during setup.`;

/** @param {URL} link @param {string} id @param {string} [host] */
export function invitationInstructions(link, id, host = '') {
  return `Set up Relay on this host for agent ${id} at ${link.origin}. Use a private, persistent profile. Skip installation and joining for a working connection. If a saved identity exists, restore it without joining again.
If openrelay is missing, use Node.js 22.15+ and npm in a POSIX shell. Only install from this trusted instance.
${install(link.origin)}

For a new connection substitute the private link below for INVITATION_URL. Never echo or save the invitation in instructions. Never ask for the owner key.
${joinCommand(host, 'INVITATION_URL')}
${link.href}

${cliCheck(link.origin, id)}
${finish}`;
}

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
Use coordination.instructions and coordination.agent_instructions from this response. Never use my owner key. For help see ${origin}/agent-coordination-skill.md.`;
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

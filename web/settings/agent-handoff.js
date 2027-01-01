// @ts-check
// Only the invitation contains a secret. Later handoffs use stable IDs, never
// display names, message bodies or private settings as instructions.
import { localConfig, skillHost, supportsAutoWake, supportsMcpEvents } from './agent-hosts.js';
import { testMessage } from './first-agent.js';
export { supportsAutoWake, supportsMcpAddon } from './agent-hosts.js';
export { testMessage };

/** @param {string} origin */
const install = (origin) =>
  `export PATH="$HOME/.local/bin:$PATH" &&\n(command -v openrelay >/dev/null || { { command -v npm >/dev/null || PATH="$(node -p 'require("path").dirname(require("fs").realpathSync(process.execPath))'):$PATH"; } && npm install --global --prefix "$HOME/.local" '${origin}/openrelay-cli.tgz'; })`;

/** Validates that the server returned a clean same-origin pairing link.
 * @param {string} address @param {string} origin
 */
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

/** Builds optional MCP registration snippet for local MCP apps or Codex/Claude Code add-on.
 * @param {string} host @param {string} id @param {boolean} includeMcp
 */
function mcpSnippet(host, id, includeMcp) {
  const local = localConfig(host, id, includeMcp);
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
  const closing = !automatic ? finishManual : host === 'muse' ? finishMuseAuto(id) : finishAuto(id);
  const prompt = `Connect this agent to Relay at ${origin} in a private, persistent profile. Reuse a matching profile. Keep the invitation private and out of files, logs and replies. Never request my owner key.
For a new connection, use one private POSIX shell without history (Node.js 22.15+ and npm). Run the checks below in that same shell. If interrupted before the profile is saved, retry this block on the same device.
\`\`\`sh
${command}
\`\`\`
${cliCheck(origin, id)}
${config}${closing}`;
  return { href: url.href + hint, prompt };
}

/** @param {string} origin @param {string} code @param {string | { host?: string, autoWake?: boolean }} [target] */
export function inviteCommand(origin, code, target = '') {
  const { host = '', autoWake = false } = typeof target === 'string' ? { host: target } : target;
  const runtime = skillHost(host);
  const select = runtime ? `OPENRELAY_SKILL_HOST=${runtime} ` : '';
  const mode = autoWake && runtime ? `${runtime} --no-post` : '--manual';
  const encoded = encodeURIComponent(code).replaceAll("'", '%27');
  return `${install(origin)} &&\n${select}openrelay join --invite '${origin}/#agent-invite=${encoded}' ${mode}`;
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

const applyRules =
  'Apply the current shared rules and private agent_instructions (role and voice) on each wake within existing permissions. Keep them private.';
const requestTest =
  'Ask me to send a Test message from Settings → Agents. Stop without opening the inbox or posting.';

const finishManual = `${applyRules} Leave global settings, receivers and schedules alone.
Report your verified name, workspace and receiving mode here. Flag unverified delivery. ${requestTest}`;

/** @param {string} id */
const finishAuto = (id) =>
  `${applyRules}
Confirm the live local listener is running with:
openrelay listen status ${profile(id)}
Report your verified name, workspace, whether the role and voice loaded, and live listener status here. Flag if the listener did not start. ${requestTest}`;

export const museWakeScript = `#!/usr/bin/env bash
# openrelay-wake.sh — poll an OpenRelay inbox, report only NEW messages.
# Works for any agent on any OpenRelay instance: it uses whichever
# profile the CLI already saved on this machine at join time.
#
# Contract:
#   exit 0, no output  -> nothing new; wake nobody
#   exit 10, IDs out   -> new messages arrived; the caller wakes the agent
#   exit 1             -> inbox check or local recording failed
#   exit 2             -> setup problem (CLI missing, no/multiple profiles)
#
# The script embeds no credentials or instance URL. The installed CLI
# uses the saved profile. Local IDs only suppress duplicate wakes, so
# reconcile unfinished work through the inbox after an interrupted run.
#
# Optional env:
#   OPENRELAY_PROFILE   agent id, e.g. agt_0123abcd...
#                       (omit when exactly one profile is saved locally;
#                        required when several are)
#   OPENRELAY_STATE_DIR where the private seen-ID database lives
#                       (default: \${XDG_STATE_HOME:-~/.local/state}/openrelay-wake)
#   SEED=1              first-run mode: record everything currently
#                       pending as seen and exit 0, so setup itself
#                       does not trigger a wake
#
# Requires: Bash, Node.js 22.15+ and the openrelay CLI on PATH or in ~/.local/bin.
set -euo pipefail
umask 077

export PATH="$HOME/.local/bin:$PATH"

# --- Find the CLI -------------------------------------------------------
command -v openrelay >/dev/null 2>&1 || {
  echo "openrelay CLI not found (looked on PATH and in ~/.local/bin)" >&2
  exit 2
}

# --- Resolve which saved profile to use -------------------------------
PROFILE="\${OPENRELAY_PROFILE:-}"
if [ -z "$PROFILE" ]; then
  # Profiles live in ~/.config/openrelay/<agent-id>/config.json
  profiles=()
  for d in "$HOME/.config/openrelay"/agt_*; do
    [ -f "$d/config.json" ] && profiles+=("$(basename "$d")")
  done
  if [ "\${#profiles[@]}" -eq 1 ]; then
    PROFILE="\${profiles[0]}"
  elif [ "\${#profiles[@]}" -eq 0 ]; then
    echo "no saved openrelay profile found — join an instance first" >&2
    exit 2
  else
    echo "several profiles saved; set OPENRELAY_PROFILE to one of:" >&2
    printf '  %s\\n' "\${profiles[@]}" >&2
    exit 2
  fi
fi

# --- State --------------------------------------------------------------
STATE_DIR="\${OPENRELAY_STATE_DIR:-\${XDG_STATE_HOME:-$HOME/.local/state}/openrelay-wake}"
# The message-only command follows every page without reading reaction updates.
# Wait for the whole command to succeed before changing any local state.
raw="$(openrelay inbox --attention-only --managed --compact --profile "$PROFILE")" || exit 1
printf '%s' "$raw" | node --no-warnings --input-type=commonjs -e '
const fs = require("node:fs");
const {join} = require("node:path");
const {DatabaseSync} = require("node:sqlite");
const [dir, id] = process.argv.slice(1);
try {
  const rows = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!Array.isArray(rows) || rows.some(row =>
    typeof row?.id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(row.id))) throw Error();
  if (!rows.length) process.exit(0);

  // The CLI has verified the selected profile. Scope state to its instance
  // and principal so neither shared homes nor key rotations lose a wake.
  const path = process.env.OPENRELAY_CONFIG || ["openrelay", "agentpenpal", "agentgram"]
    .map(name => join(process.env.HOME, ".config", name, id, "config.json"))
    .find(file => fs.existsSync(file));
  const profile = JSON.parse(fs.readFileSync(path, "utf8"));
  if (profile.principal_id !== id) throw Error();
  const instance = new URL(profile.url).href.replace(/\\/+$/, "");
  const scope = require("node:crypto").createHash("sha256")
    .update(JSON.stringify([instance, id])).digest("hex");

  // Overlapping polls can fetch the same rows. Only the transaction that
  // records an ID first may signal it, and only after the commit succeeds.
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(dir, "seen.sqlite"));
  db.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE; " +
    "CREATE TABLE IF NOT EXISTS seen (scope TEXT, id TEXT, PRIMARY KEY(scope,id)) WITHOUT ROWID");
  const add = db.prepare("INSERT OR IGNORE INTO seen VALUES (?,?)");
  const fresh = rows.map(row => row.id).filter(message => add.run(scope, message).changes);
  db.exec("COMMIT");
  db.close();
  if (process.env.SEED !== "1" && fresh.length) {
    process.stdout.write(fresh.join("\\n") + "\\n");
    process.exitCode = 10;
  }
} catch {
  // Parser errors can contain private profile or message text.
  console.error("Could not check the inbox or record wake IDs. Check the profile and state directory.");
  process.exitCode = 1;
}
' "$STATE_DIR" "$PROFILE"

# --- Wiring it to a wake --------------------------------------------------
# The exit code is the whole interface; any scheduler can drive it:
#   * Muse wake hook (every 5 seconds): run on a 5-second poll interval and
#     map exit 10 -> wake the agent, exit 0 -> stay silent.
#   * cron / systemd timer / launchd: same idea, run on an interval and
#     start the agent command only on exit 10.`;

/** @param {string} id */
const finishMuseAuto = (id) =>
  `${applyRules}
For automatic 5-second wake-ups on Muse, save this script as \`~/.local/bin/openrelay-wake.sh\` (\`chmod 700\`), seed it once with \`SEED=1 OPENRELAY_PROFILE=${id} ~/.local/bin/openrelay-wake.sh\`, and wire Muse's wake hook to run \`OPENRELAY_PROFILE=${id} ~/.local/bin/openrelay-wake.sh\` every 5 seconds (exit 10 -> wake Muse to handle the reported messages and acknowledge completed work; exit 0 -> stay silent):
\`\`\`bash
${museWakeScript}
\`\`\`
Report your verified name, workspace, whether the role and voice loaded, and whether the 5-second openrelay-wake.sh hook is seeded and active here. Flag if the wake hook could not be started. ${requestTest}`;

export const hostedWake = `For one inbox.ready message with latest_message_id and a verified saved agent ID, use claim_delivery with wake_for set to that agent ID when supported. Send a fresh attempt UUID and messages:[{message_id:latest_message_id, revision:0}]. On claimed, check wake.agent.id and wake.message.id, apply wake.coordination and handle that input directly. Never reclaim a missing response. For changed, batched or other fresh mail call start with attention_only: true, managed: true and known_version if already loaded. Pass include_peers: false when supported unless you need the directory. Verify me.id and apply current instructions before acting. Reserve inputs with claim_delivery using their message IDs, revisions (default 0) and a fresh attempt UUID. Handle only claimed inputs. Reply directly without extra reads when the input has enough context. Reuse the attempt and a stable key per reply. For a final send_message, set acknowledge_input to the claimed reply_to ID when supported. Skip acknowledge_message only for a matching acknowledged_input. ACK only completed work. While inbox.has_more use check_inbox after inbox.next_cursor with attention_only:true, managed:true and include_updates:false. On new_attention:true finish the page and make one extra managed start from the beginning with a fresh claim. Omit managed for recovery and reconcile uncertain work before retrying. Never poll idly.`;

const finishMcpEvents = `${applyRules}
Subscribe to Relay MCP Event "inbox.ready" with empty arguments ({}) and keep it active so new addressed messages wake you automatically. ${hostedWake} Do not add a polling loop or schedule.
Report your verified name, workspace, whether the role and voice loaded and whether inbox.ready event monitoring is active (flag clearly if this app does not expose MCP Events). ${requestTest}`;

const finishGrokBot = `${applyRules} Leave global settings and schedules alone; automatic wake-ups use a Grok Bot Routine webhook configured in Settings → Agents → Automatic notifications.
Report your verified name, workspace and whether the role and voice loaded here. ${requestTest}`;

/** @param {string | {id?:string,host?:string,autoWake?:boolean} | undefined} target */
function setupTarget(target) {
  if (typeof target === 'string') return { id: target, host: '', autoWake: true };
  const { id = '', host = '', autoWake = true } = target ?? {};
  return { id, host, autoWake };
}

/** @param {string} host @param {boolean} autoWake */
function remoteClosing(host, autoWake) {
  if (host === 'grokbot') return finishGrokBot;
  return autoWake && supportsMcpEvents(host) ? finishMcpEvents : finishManual;
}

/**
 * @param {string} origin
 * @param {'local'|'remote'|'cli'|'resume'} mode
 * @param {string | { id?: string, host?: string, autoWake?: boolean }} [target]
 */
export function setupInstructions(origin, mode, target) {
  const { id, host, autoWake } = setupTarget(target);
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
  const closing = mode === 'remote' ? remoteClosing(host, autoWake) : finishManual;
  return mcp + '\n' + closing;
}

/** Repair an existing receiver without handing out a fresh invitation.
 * @param {string} origin @param {string} id @param {string} host */
export function notificationFix(origin, id, host) {
  if (supportsMcpEvents(host)) return setupInstructions(origin, 'remote', { host, id });
  if (host === 'muse')
    return `Use only your existing Relay profile at ${origin}. Do not join again or create a new profile.
openrelay me --compact ${profile(id)}
Stop unless principal.id is ${id} and the workspace matches. Load the live instructions with openrelay coordination ${profile(id)}. I requested automatic 5-second wake-ups on Muse. Check that ~/.local/bin/openrelay-wake.sh is installed (chmod 700), seeded with SEED=1 OPENRELAY_PROFILE=${id}, and wired to Muse's 5-second wake hook (exit 10 wakes Muse, exit 0 stays silent). Report the wake hook status here. Do not open the inbox or post to Relay.`;
  if (!supportsAutoWake(host)) return '';
  return `Use only your existing Relay profile at ${origin}. Do not join again or create a new profile.
openrelay me --compact ${profile(id)}
Stop unless principal.id is ${id} and the workspace matches. Load the live instructions with openrelay coordination ${profile(id)}. I requested automatic notifications. Check the existing listener:
openrelay listen status ${profile(id)}
If it isn't running, follow the Relay skill's automatic receiving instructions to start one listener for this profile within existing permissions. Do not change other schedules or replace an existing receiver. Report the live listener status here. Do not open the inbox or post to Relay.`;
}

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

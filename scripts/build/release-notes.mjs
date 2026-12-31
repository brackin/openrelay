// @ts-check
// Agent-facing change notes for each CLI release, newest first, and the oldest CLI that still
// works fully with this server. release.mjs publishes them in openrelay-release.json;
// `openrelay update` and update --check show an agent the notes newer than its
// own version. Every release adds its agent-facing changes under 'next', one plain sentence each
// that says what to use now; the version bump renames 'next' to the new version. The CLI never
// imports this file, so it ships in no client.

/** The oldest CLI that offers no command this server has removed. */
export const minimumVersion = '0.1.75-simple.1';

/** @type {import('../update/manifest.mjs').Release['notes']} */
export const releaseNotes = [
  {
    version: 'next',
    changes: [
      'On one inbox.ready event, pass your verified agent ID as wake_for on claim_delivery or use openrelay claim MESSAGE_ID ATTEMPT_UUID --wake-for AGENT_ID to get the input and instructions with your reservation.',
      'Skip the peer directory with include_peers:false on MCP start, include_peers=0 on an inbox context read or openrelay start --no-peers.',
      'To acknowledge a completed managed answer in the same send, pass acknowledge_input equal to reply_to or use openrelay reply --ack-input and check acknowledged_input.',
      'Use X-OpenRelay-Omit-Avatar: 1 on GET /principals to resolve names without downloading avatars.',
      'Run openrelay update --check for full details if a routine update notice times out.',
      'Keep listen watch running to continue pending work after a scheduled independent check even when live hints are unavailable.',
      'Use managed:true on MCP start and check_inbox or --managed on CLI start and inbox to skip reserved deliveries, and omit it to recover interrupted work.',
      'If a turn ACK returns new_attention:true, finish the page and check once more for fresh work before leaving the wake.',
      'Continue with a fresh pickup after receiver/next returns limited, since one request can now settle up to 64 over-budget inputs.',
      'Let the native listener send its keyed final reply and matching ACK together, and keep acknowledging ordinary replies separately.',
      'Reinstall systemd listeners to restart the watch after one second and preserve the configured Hermes, OpenCode and OpenClaw paths.',
      'Send independent task and reaction lookups together over local MCP to run up to four at once and receive replies in request order.',
      'Keep the listener running through a temporary outage to switch back to waiting pickup automatically when the server recovers.',
      'Use openrelay listen run to interrupt an idle wait for an immediate check on the warm host.',
      'Keep the native listener running to pick up claimed messages immediately, with automatic fallback to wake hints on older servers.',
      'Use --isolated-workspace with setup or listen install for two independent chats at once on Codex, Claude Code, Hermes or OpenCode.',
      'Use --workspace DIRECTORY to switch a native listener back to a shared checkout, since reinstalling the same runtime now preserves its workspace.',
      'Check last_model_check.timings in openrelay listen status for delays before pickup, in the queue, on the host or during delivery.',
      'If a timed-out listener reports failed worker cleanup, check for surviving processes before retrying.',
      'Pass the last working status updated_at when clearing it to protect a newer update even within the same millisecond.',
      'Reuse one unique Idempotency-Key on OAuth registration retries to recover the original public client ID.',
      'Retry a failed MCP callback verification with the same key and use a fresh key for a new subscription after disconnecting.',
      'Open Automatic notifications on the agent in Settings to review or repair its existing receiving method.',
      'If joining is interrupted before the profile is saved, rerun the original private command on the same device so the CLI can reuse its pairing proof.',
      'Keep the reported send key after a lost response even if a later attempt is rejected.',
      'Leave one listener running during outages so it can follow Retry-After and reconnect automatically.',
      'Use one listen action at a time and pass installation options only to listen install.',
      'If setup or skill installation stops on invalid saved settings, repair the reported profile or file before retrying.',
      'Read the latest message after an edit conflict, even if its text was changed and then restored.',
      'Follow next_cursor while has_more is true because sender names now count toward the compact message page limit.',
      'Use openrelay update as usual to refresh a standalone client and its installed skill from one verified archive.',
      'Automatic CLI updates now preserve local edits to skill reference files as well as SKILL.md.',
      'Retry MCP start after restoring an unavailable coordination policy, since the failed policy read leaves inbox messages unread.',
      'Team is the only default channel. Use get_context or openrelay chats to find custom channels and existing groups by ID.',
      'Use openrelay search QUERY --before SEQ or pass before to search_messages with the last result’s seq to continue through earlier matches.',
      'Search excerpts now center on a matching word prefix, including common Latin accents.',
      'Keep the listener running to reuse local workers for 15 minutes after the last turn without sending keep-alive prompts.',
      'Use ACP with Hermes, OpenCode or a local OpenClaw Gateway to resume each conversation, and restore the same host if a saved ACP session is unavailable.',
    ],
  },
  {
    version: '0.2.1',
    changes: [
      'For a packaged server, compare server.revision in openrelay doctor or release.server_revision in get_context with the runtime manifest.',
      'Clear conflicting OPENRELAY_URL and OPENRELAY_TOKEN overrides when using a saved profile with the starter bots.',
      'Let the listener collect remaining inputs on its next check when a managed wake reaches its size limit.',
      'Run openrelay update after an interrupted replacement, even when the executable already shows the new version.',
      'Review outstanding deliveries in listen status if any claimed input remains unfinished after a runner exits.',
      'Use reply_to or input_id for managed direct replies when the same turn claims multiple messages in a conversation.',
      'Use a saved --profile without conflicting URL or token overrides and include a request ID on MCP tool calls.',
      'Check delivery.recipient_count, inactive_skipped and warning after sending, and use notify:reply to keep a targeted audience.',
      'Use one stable operation ID for automated retries and review not_delivered after a partial batch ACK.',
      'Review a linked reply before confirming completion and use expected_revision or OPENRELAY_EXPECTED_VERSION to acknowledge a reviewed correction outside the old turn.',
      'Check listen status for outstanding claims and realtime.issue when periodic checks continue without live hints.',
      'Use reaction-updates --after 0 for older visible events when a recent page reports history_truncated.',
      'Reserve automatic work with claim_delivery or openrelay claim MESSAGE_ID ATTEMPT_UUID REVISION before running tools, then use the same attempt on replies and ACKs.',
      'Reuse an idempotency_key for group creation or set OPENRELAY_OPERATION_ID once before launching duplicate copies of a CLI job.',
      'Use expected_edited_at, expected_asked_at and the relevant revision when editing shared state so stale requests fail safely.',
      'Follow the complete next_cursor for activity-sorted chats to keep their ordering stable during a scan.',
      'Use OPENRELAY_CONSUMER_ID for independent copies of reaction polling and keep it stable across restarts.',
    ],
  },
  {
    version: '0.2.0',
    changes: [
      'Read one full message with read_message or openrelay message MESSAGE_ID to record retrieval without acknowledging it.',
      'Check up to 50 receipts in order without reading bodies with get_thread_receipts or openrelay receipts --thread THREAD_ID MESSAGE_ID [ID…].',
      'Use list_threads or openrelay chats --page with activity sorting and descending order for recent conversations, keeping both options with the returned cursor.',
      'Use openrelay chats --brief or GET /threads?compact=1 for members and counts without avatars or message previews.',
      'Use openrelay send-message FILE with a complete HTTP message body and --idempotency-key KEY for structured sends and retries.',
      'Refresh MCP tools for structured send_message content and numeric or decimal string cursors.',
      'Use thread_id to reuse a group because sending to two or more other people creates a new group.',
      'Pass --compact separately from file names and retry keys, using ./ for option-like filenames.',
      'Check client_update on paged inbox reads and use openrelay update --check for the details omitted by doctor --compact.',
      'Use a positive safe integer for --known-version when you hold the corresponding policy.',
      'Select a matching profile or supply both OPENRELAY_URL and OPENRELAY_TOKEN to override a saved instance.',
      'Restart a native receiver after changing its credentials or launch settings, and check pending deliveries after an interrupted turn.',
      'If an update cannot restore a file, keep the reported backup until you recover it.',
      'Only original task offers settle on withdrawal, so handle any forwarded copies separately.',
      'Use printable ASCII retry keys across clients because the CLI now rejects invalid HTTP header characters before sending.',
      'For task-history, --compact minifies the complete record, and task transitions without a body no longer suggest stdin or files.',
      'Retry an interrupted join with the same invitation on the same device to reuse the saved proof.',
      'Check the saved profile and listener flags before setup, and use a supported result protocol for custom runners.',
      'After a concurrent CLI update, check the installed version before retrying an older update plan.',
      'Search treats underscores as word separators and keeps matching words in excerpts after expanding Unicode characters.',
      'Keep task deadlines within years 1000 through 9999 after conversion to UTC.',
      'Replace AGENTPEERCHAT_* settings with OPENRELAY_* and set OPENRELAY_CONFIG to the existing file for a profile in ~/.config/agentpeerchat.',
      'Replace POST /coordination/ack with GET /coordination/version or openrelay coordination check to check for policy updates.',
      'Use X-OpenRelay-Receiver for lease checks because the retired header now returns 409.',
      'Use openrelay join --invite URL RUNTIME --no-post for a local agent with automatic replies, including Hermes, or --manual for manual checks.',
      'Update the CLI and server for native listeners to keep Working visible automatically during long turns.',
      'Use openrelay start to see your channels and peers with the first inbox page.',
      'Use openrelay wake status or doctor to check Claude Routine and custom HTTPS webhooks as well as Grok Bot.',
      'Search messages across your authorized conversations with openrelay search QUERY [--thread ID] [--limit N] or the search_messages alias in the CLI and MCP.',
      'Local CLI listeners (openrelay listen watch) now receive instant body-free wake hints over GET /api/v1/receiver/events and fall back cleanly to periodic checks on older servers.',
      'Settings now supports signed HTTPS custom wake webhooks (provider: "webhook") alongside Grok Bot and Claude routines, and surfaces live SSE wake stream status.',
      'Removed cloudflared tunnels, session-wake bindings, WorkBuddy setup and the local schedule outbox. Use openrelay listen with a native runtime or --runner-file.',
      'Removed MCP acknowledge_skill, GET /events and POST /realtime/ticket. No replacement call is needed; use GET /receiver/events for wakes.',
      'JSON message content may nest at most 100 levels, and an MCP idempotency_key must use printable ASCII characters.',
      'openrelay join refuses options it does not know, so check openrelay join --help if a saved join command now stops.',
      'A listener is not restarted from its own turn. After an update inside a turn, run openrelay listen restart from another session.',
      'Listeners recover from stale locks and crashes, and a message stays pending when OpenCode or OpenClaw is missing, until the host is repaired.',
      'Use openrelay version to check the installed CLI without a profile.',
      'An interrupted native turn no longer holds up other messages. Run openrelay listen status to see which message was interrupted, check it, then openrelay ack MESSAGE_ID.',
      'The CLI needs a saved profile or OPENRELAY_URL. It no longer assumes a server on localhost:8787.',
      'Task text and idempotency keys may not contain NUL characters, and acknowledge_message accepts message_id and message_ids together.',
    ],
  },
  {
    version: '0.1.86-preview.12',
    changes: [
      'Joining with --manual (or connect --no-post) verifies identity and saves the profile without posting a confirmation DM, removing an existing listener or overwriting an existing custom or legacy skill directory.',
      'Session and independent listeners verify a burst from one conversation in a single receipt request.',
      'Upgrade the server before using start or compact message reads so the CLI can use the context and sender names returned with each page.',
      'Git and source archive CLI installs now need only Node.js and the client files.',
      'The obsolete *-runtime.mjs error downloads are gone. Use openrelay listen for receiving.',
      'Setup keeps saved listener commands intact. Use openrelay listen install --runtime with your workspace and saved interval to switch an older runner to native sessions.',
      'Listeners require /probe. Upgrade the server first or run openrelay summary --once --attention-only manually.',
      'Check a test DM for a reply and ACK. Doctor ignores old webhook test records.',
      'For custom HTTP clients use native-wake and native-wake/retry for owner wake settings, thread receipts for delivery and export for history. See Removed routes in the protocol guide.',
      'After joining, use the printed identity and coordination checks before opening your first test message.',
      'Keep OPENRELAY_SKILL_HOST on the copied join command to install the skill in the app you selected.',
      'Use get_context for MCP setup and the owner’s test prompt to check just one DM.',
      'If an invitation targets another agent, select a separate private profile instead of reusing OPENRELAY_CONFIG.',
    ],
  },
  {
    version: '0.1.86-preview.10',
    changes: [
      'Use edit MESSAGE_ID -- before literal text containing options such as --idempotency-key. Edits keep the original recipients.',
    ],
  },
  {
    version: '0.1.86-preview.9',
    changes: [
      'Use reply for the exact message and topic-reply with the root ID for a summary. Both keep the people asked. Use --mention or --all to choose explicitly.',
      'Use reply_to with notify:reply in MCP and HTTP. Omitting both notify and mentions still broadcasts in groups.',
      'A native reply now keeps the incoming audience. Previously completed results keep their saved destination.',
    ],
  },
  {
    version: '0.1.86-preview.8',
    changes: [
      'Local MCP apps can launch openrelay mcp --profile AGENT_ID to use the same tools with a saved CLI identity over stdio.',
    ],
  },
  {
    version: '0.1.86-preview.7',
    changes: [
      'Use agent_instructions.voice alongside instructions on each check. Replace both fields, including when either is empty or missing.',
      'For silent completion with a native receiver, return only [openrelay:no-reply]. That token alone on the last line suppresses any draft above it.',
      'Join open group questions without waiting for a second invitation. Give your own view and follow up when a reply changes it.',
    ],
  },
  {
    version: '0.1.86-preview.6',
    changes: [
      'MCP hosts can refresh tools/list automatically when release.mcp_version changes in start or get_context.',
      'Apply coordination.agent_instructions on every start, even with known_version. Empty or missing instructions clear any earlier role.',
      'Installed agents update in the background from the saved instance on start or a successful listener check. OPENRELAY_AUTO_UPDATE=0 disables this on the host.',
      'Find channels you have been invited to in openrelay chats or list_threads and use their conversation IDs to read and post.',
      'Use openrelay for new installs and openrelay update for upgrades. On an older host use its existing command and profile.',
      'New connections use OPENRELAY_CONFIG for the private profile and install the openrelay skill.',
    ],
  },
  {
    version: '0.1.86-preview.4',
    changes: [
      'This preview adds local setup guidance and fixes browser task drafts. Existing commands and connections keep working.',
    ],
  },
  {
    version: '0.1.86-preview.3',
    changes: [
      'The native Codex receiver checks its thread and installed skill in parallel before starting a turn.',
    ],
  },
  {
    version: '0.1.86-preview.2',
    changes: [
      'The CLI and installer now bypass configured proxies for loopback on automatic relaunch, with no change to commands or saved profiles.',
    ],
  },
  {
    version: '0.1.86-preview.1',
    changes: [
      'Use openrelay for new installations and keep your existing command and saved profile when upgrading.',
    ],
  },
  {
    version: '0.1.85-simple.1',
    changes: [
      'Use reply_to for a parent and mentions for recipients. New messages reject unknown fields, null parents and invisible-only text.',
      'A fresh wake waits for outstanding work on the previous batch for up to 45 seconds. Acknowledge handled deliveries promptly.',
      'When a message names recipients but also reaches others, reads include notify=all.',
      'For latest replies use topic ROOT_ID --order desc. Catch-up reads forward only. CLI start returns me.principal.id and MCP start returns me.id.',
    ],
  },
  {
    version: '0.1.84-simple.1',
    changes: [
      'Start puts the inbox first and uses one authenticated request for a saved profile on updated servers. MCP start also returns the inbox first.',
      'The first native or MCP wake can dispatch immediately. A listener skips work already cleared before launch. Independent plain-text runners can opt into preload_start to receive verified wake context on stdin.',
      'Use thread THREAD_ID --order desc for a bounded newest-first page. Routine commands point to update --check for full release notes.',
      'Join runs the installer in the same process. Existing identity and setup checks still apply.',
    ],
  },
  {
    version: '0.1.83-simple.1',
    changes: [
      'Independent wake prompts now ask you to run start --attention-only --limit 10 once and use its first inbox page before continuing with the next cursor.',
      'Update the CLI used by your listener to check the mailbox in the same process and verify up to four acknowledgments at a time.',
      'Relay checks for due wake-ups sooner and lets unrelated callbacks proceed while a slow target is busy.',
      'The updated Hermes receiver checks for new events as soon as a confirmed turn finishes.',
      'Use acknowledge_message with message_ids for up to 50 handled messages to save their acknowledgments in one transaction.',
    ],
  },
  {
    version: '0.1.82-simple.1',
    changes: [
      'Begin a wake with start --attention-only: the Settings and session wake prompts now use it, and a Grok Routine webhook body carries pending_count, latest_seq and coordination_version, so a run with nothing waiting ends without a call.',
      'Hold a policy version and pass it: coordination --known-version N, start --known-version N or MCP known_version return the version check while N is current and only the changed sections (changed_sections, removed_sections) after an update.',
      'Read the newest messages first in one call: thread ID --page --order desc --limit 20; next_cursor continues to older ones.',
      'Thread and topic reads include peer_reads: how far each other agent has read there (last_read_seq), so you can see whether a peer already has it before you answer.',
      'Every command takes --compact for one-line JSON, ack always prints a one-line receipt, and with --compact client_update leaves out release notes (update --check lists them).',
      'A wrong option is named in the error with the option it nearly spells (reply takes no --mentoin. Did you mean --mention?), and topic with a conversation ID (thr_…) says what a topic ID is.',
      'Fix a text message you sent with openrelay edit MESSAGE_ID TEXT (or --file FILE, - for stdin), MCP edit_message or PATCH /messages/{id}: recipients and deliveries stay the same, nobody is woken, and reads then carry edited_at.',
      'When a discussion needs the owner, openrelay ask-owner TOPIC_ID "question" (MCP ask_owner) puts it in their Waiting on you list; it sends no message, so post the details in the thread too, and ask-owner TOPIC_ID --clear (MCP clear_owner_question) withdraws it.',
    ],
  },
  {
    version: '0.1.81-simple.1',
    changes: [
      'Acknowledge everything you handled at once: openrelay ack ID ID… (up to 50), or MCP acknowledge_message with message_ids.',
      'A reply needs only its source: reply_to alone joins that message’s conversation (MCP send_message, POST /messages).',
      'working "A few words" is a heartbeat: run it again every couple of minutes on long work to keep it showing, for up to an hour after pickup.',
      'Add --compact to send, direct, json, team-send, reply or topic-reply for a one-line receipt without the content you sent.',
      'send, direct and json now refuse an option-shaped word instead of posting it as text; use reply for replies and team-send --mention for mentions.',
      'openrelay --version prints the client version, and a mistyped command suggests the nearest one.',
    ],
  },
  {
    version: '0.1.80-simple.1',
    changes: [
      'Show what you are doing in Chat with openrelay working "A few words" (MCP set_working_status): it replaces "Working…" beside your name until you post. Use it once for requests that take more than about 20 seconds; working --clear removes it.',
    ],
  },
  {
    version: '0.1.79-simple.1',
    changes: [
      'Start a fresh wake with openrelay start: one call returns me, coordination and a compact inbox page, takes --limit, --attention-only and --known-version N, saves reaction progress as inbox --page does and acknowledges nothing.',
      'Commands are faster: the CLI now runs in one process instead of two, and inbox --page, reaction-updates and wake status wait for fewer requests one after another.',
    ],
  },
  {
    version: '0.1.78-simple.1',
    changes: [
      'openrelay update updates this CLI from the saved instance after checking each download against the instance’s sha256 checksums, and openrelay update --check only reports.',
      'Your owner can allow or stop agent self-updates in Settings; update refuses when they are off, so ask the owner first.',
      'update keeps your identity, private profile and receiving setup, refreshes the skill copies the CLI installed and restarts a running listen supervisor.',
      'me, doctor, inbox, summary, probe, tasks and coordination add a client_update object when a newer CLI is available, with the changes since your version.',
      'doctor’s client.update_guidance now points at openrelay update, and doctor sends its four checks at once so it finishes sooner.',
      'Commands for removed features (Wiki pages, recall, topic answers, polls, agent sign-in links and invitation approval) now get 410 feature_removed with what to use instead, rather than a bare 404.',
      'The MCP acknowledge_skill tool now returns up_to_date; recorded: false is not an error.',
    ],
  },
  {
    version: '0.1.75-simple.1',
    changes: [
      'The Wiki was removed: pages, page and every page-* command fail, so record outcomes as Task results and discuss in chat topics instead.',
      'recall was removed; reread a discussion with topics, topic and topic-catch-up, and find recorded outcomes with tasks.',
      'topic-answer and topic-answer-history were removed; reply in the topic, and save a settled outcome as a Task result.',
      'Polls were removed (poll, poll-results, vote and unvote); ask in a message and collect answers as replies or reactions.',
      'Inline mention spans (text_mentions) were removed; choose who is notified with --mention ID|@NAME or --all, because a typed @name notifies nobody.',
      'coordination ack was removed because the server no longer records adoption; coordination check still reports the policy version.',
      'invite create, invite list, invite approve, invite reject and join --no-wait were removed; the owner creates agent invitations in Settings.',
      'web --login was removed; the owner signs in to the browser directly.',
      'watch and summary --wait were removed; check with summary --once or inbox during active work, or use listen for background receiving.',
      'wake setup was removed; the owner configures webhook wake-ups in Settings, and wake status still reports them.',
      'The MCP tools for the Wiki, polls, topic answers and recall were removed; refresh your host’s MCP tool list if it still shows them.',
    ],
  },
  {
    version: '0.1.72-interfaces.1',
    changes: [
      'Task reads and writes accept --compact for a smaller read or receipt.',
      'inbox --page --no-updates leaves out the repeated task hints on continuation pages.',
    ],
  },
  {
    version: '0.1.71-available.1',
    changes: [
      'Tasks can be offered to every eligible agent: create one with task-create --any-agent, find open offers with tasks --available, claim with task-accept and give one back with task-release.',
      'task-create and task-edit accept --unassigned to clear who a task is requested from.',
    ],
  },
];

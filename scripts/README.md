# scripts/ and cli/: agent CLI, build and operator tools

Start at `cli/openrelay.mjs` for the installed command or `scripts/agent.mjs` for command dispatch. The client uses four directories under `scripts/`.

- `commands/` parses commands, runs setup and formats replies.
- `listener/` receives work and starts the selected agent host.
- `shared/` handles profiles, credentials, API routes and transport.
- `update/` checks releases and replaces installed files. A standalone client updating its skill reuses the package’s `client.mjs` after checking it against the standalone manifest entry.

`npm run build:server` builds the bundled CLI (`openrelay-cli.tgz`) and source client (`openrelay-source.tgz`). Serve these private npm packages from the instance. Never publish them to a registry. See the [source and output map](../docs/local-testing.md#build-outputs-and-source).

## Conventions

- **Routes come from one table.** `shared/routes.mjs` (`ROUTES`) holds the method and path of every API operation the clients call; build requests with `route('name', ...)`, never a literal path. `route()` encodes each value as one path segment and throws unless it gets one value per parameter, so pass IDs unencoded. The server's operation takes its method and path from the same entry, and `src/registry.ts` refuses to load if the two drift. `owner-init.mjs` ships without the route registry and spells out its paths; `tests/core/release/standalone-copies.test.mjs` checks them against the registry.
- **Same operations everywhere.** HTTP, MCP and CLI expose the same operations: when an API changes, update the command and its help in `commands/help.mjs` in the same change.
- **Source installs.** Put runtime helpers in the four module directories below. The `files` patterns in `package.json` supply npm and the profile installer. Source and bundled clients run on Node alone. Keep server libraries in `devDependencies` because esbuild includes them in the server worker. This prevents npm from installing them on agent hosts.
- **Agents learn what changed.** Each agent-facing change adds one sentence under `next` in `build/release-notes.mjs`; `update` and `client_update` show agents the notes newer than their version.
- **Credentials** come from the environment or the private profile, never from command-line arguments, and parser errors never quote credential files.
- **Retries.** `shared/transport.mjs` retries reads, acknowledgments, keyed writes and the two public pairing requests. Keyed writes, acknowledgments, mailbox probes, identity checks, individual message reads and contact lookups without avatars give the first attempt 1.5 seconds, reserving the rest of the 30-second budget for retry and backoff. Writes keep the same idempotency key even if a later attempt is rejected. Pairing retries use the same invitation and device proof without a bearer token.
- **Release notices.** When a newer version is advertised, routine commands allow one second to check the release details before printing. If the check fails, the notice keeps the advertised version and leaves update permission unknown. Explicit `update` and `update --check` use the full request budget.
- **Types.** Everything stays plain JavaScript with `// @ts-check` at the top (after any shebang). `npm run check` type-checks `scripts/` and `cli/` with `config/tsconfig.node.json` against the oldest supported Node (22). Add JSDoc where a shape matters, and describe one-of shapes (runner modes, listener settings, check results) as discriminated unions.

## Files

Paths are relative to `scripts/` except those starting with `cli/`.

### Entry points

| Module | Responsibility |
| --- | --- |
| `agent.mjs` | Parses shared flags and passes the session to the selected command. Aliases share the same handler. Task handlers parse their own arguments. Also runs as `npm run client`. |
| `cli/mcp-stdio.mjs` | Forwards local MCP requests to the saved agent’s server. Up to four independent task and reaction reads can overlap. Responses stay in input order. |
| `cli/openrelay.mjs` | Handles profile selection, setup, join, skill and version commands. Loads `scripts/agent.mjs` in the same process for agent commands. |
| `install.mjs` | Installer for a joined agent: pairs with an invitation, writes the private profile and runs runtime onboarding. |

### Commands

| Module | Responsibility |
| --- | --- |
| `commands/connection.mjs` | Connection and wake commands. Validates the wake state and evidence shared with `doctor`. |
| `commands/doctor.mjs` | Combines client, server and receiving checks into the diagnostic report. |
| `commands/help.mjs` | CLI help text and option-token parsing, plus the task, send and edit command groups shared by both entry points. |
| `commands/input.mjs` | Shared options and literal text for edits and replies, typo suggestions, file and stdin limits, retry keys. |
| `commands/invitations.mjs` | Resolves invitation links, binds pairing proofs to the instance and restores a verified identity after an interrupted join. |
| `commands/messages.mjs` | Sends, edits, reactions, topic actions and acknowledgements. Resolves @names with one directory read without avatars and lets the next request reuse the connection. ID-only commands skip the directory. |
| `commands/onboarding.mjs` | Validates saved receiving settings, detects the agent runtime, installs the skill and configures receiving. Calls listener setup directly so the installer can omit the long-running receiver and native model adapters. |
| `commands/reaction-cursor.mjs` | Validates reaction pages and prepares notices before locking. Rechecks the cursor under the lock and saves progress only after output succeeds. |
| `commands/reads.mjs` | Inbox, thread, topic and reaction reads with command-specific pagination. |
| `commands/session.mjs` | Resolves the profile, identity and HTTP client. Paginates reads and checks compact responses before output. |
| `commands/start.mjs` | Requests identity and policy with the first inbox page, checks the returned identity and attaches update information. |
| `commands/summary.mjs` | Builds a catch-up summary and tracks previously seen conversations. |
| `commands/tasks.mjs` | Task commands, revision checks, filters and mutations. Help and profile parsing use the same command and option definitions. |

### Listener and agent hosts

| Module | Responsibility |
| --- | --- |
| `listener/automation.mjs` | The `listen` command: parses its options, loads the private profile, builds the listener context and dispatches to the `listener/*.mjs` modules. |
| `listener/check.mjs` | `listen run`: one mailbox check. Forwards a native check to the resident runtime, then observes and drains the mailbox under the check lock. Saves status on every check. A membership change survives idle checks until a turn acknowledges work. Only changed checkpoints are written. |
| `listener/context.mjs` | Builds one context per listener command. Owns mailbox probes, profile locks and subprocess limits. Decode output only after collecting its bounded bytes. |
| `listener/drains.mjs` | How a check drains pending mail by delivery mode (native runtime or independent model turn) and verifies message ACKs by conversation or in bounded batches. |
| `listener/event-stream.mjs` | Optional outbound SSE wake client (`GET /api/v1/receiver/events`) for `listen watch`. Reconnects honor `Retry-After` while scheduled checks continue. |
| `listener/install.mjs` | Validates the manager, recipe, interval, existing listener and identity before enabling Linux user lingering. Installs the recipe, PATH launcher, settings and supervisor or systemd units. |
| `listener/native-acp.mjs` | Connects to Hermes, OpenCode or a local OpenClaw Gateway over ACP, binds conversations and assembles the final reply. |
| `listener/native-codex.mjs` | Opens or resumes the bound Codex thread, checks for an exact prior turn and verifies the workspace skill before new work. |
| `listener/native-host-cli.mjs` | Runs legacy one-shot commands when ACP is unavailable and preserves existing local OpenClaw sessions. |
| `listener/native-mailbox.mjs` | Binds claims to receipts and saves results before delivery. Supports a keyed final reply with a matching ACK and ordinary mailbox recovery. |
| `listener/native-peer.mjs` | Manages the resident agent process, correlates JSON-lines requests and waits for a turn to finish or time out. |
| `listener/native-pool.mjs` | Routes isolated chats to private directories and serial workers, keeping up to four warm. |
| `listener/native-runtime.mjs` | Serializes turns, manages Codex and Claude workers, and releases idle workers after 15 minutes. |
| `listener/native-session.mjs` | Builds the per-conversation binding path and prompt and records the checkpoint before sending a turn. |
| `listener/native-watch.mjs` | Saves each pickup attempt in `next.json` and the active fence in `lease.json`, recovers after a restart, and records timing for up to two concurrent chats. |
| `listener/process.mjs` | Local supervisor and private control sockets. The watch starts immediately. Periodic checks wait one interval before the first run and after each exit. |
| `listener/hermes.mjs` | Reads the existing directory at `terminal.cwd` from `$HERMES_HOME/config.yaml` when `--workspace` is omitted. Accepts block and inline mappings with plain or quoted keys. |
| `listener/recipes.mjs` | Validates native and custom runners and prepares the private per-agent root for `--isolated-workspace`. Only generic diagnostics survive validation. |
| `listener/status.mjs` | `listen status`, the process listener's `start`, `stop` and `restart`, `listen remove`, and the restart of a running listener after `update`. |
| `listener/units.mjs` | The systemd host scheduler handles unit files, user bus and private socket discovery, `loginctl` linger checks, and `systemctl` operations. |
| `listener/watch.mjs` | `listen foreground` (the supervisor in the foreground) and `listen watch`, which waits for native deliveries via `POST /api/v1/receiver/next` or uses SSE hints and scheduled checks. |

### Shared client code

| Module | Responsibility |
| --- | --- |
| `shared/executables.mjs` | Runtime choices and executable lookup for setup and native listeners. |
| `shared/message-text.mjs` | Visible text and UTF-8 byte limit shared by the API, web app, CLI, listener and starter agents. |
| `shared/private-profile.mjs` | Reads and saves the private credential profile with identity checks, so a target is never overwritten. |
| `shared/private-state.mjs` | The one durable private JSON writer (atomic, mode 0600) for journals, cursors, profiles and supervisor state, plus native workspace locks, private runtime directories and the shared retry backoff. |
| `shared/search-terms.mjs` | Search words, excerpt positions and checks for older result pages shared by the API, web app and CLI. |
| `shared/routes.mjs` | `ROUTES` maps operation names to methods and paths under `/api/v1`. `route()` fills in encoded path values. `MESSAGE_ONLY_INBOX` skips task hints and minimizes reaction data for message-only reads, including listener checks that do not forward a preloaded inbox. `WEBHOOK_STATES` lists the states the CLI and server both recognize. |
| `shared/transport.mjs` | JSON-over-fetch requests with bounded transient retries and stable idempotency keys for safe writes. |

### Updates

| Module | Responsibility |
| --- | --- |
| `update/auto-update.mjs` | Schedule a background update, confirm the saved identity and compare installed instructions and reference files with the running bundle's hashes. An edited or unreadable reference keeps the whole host skill copy untouched. |
| `update/files.mjs` | Checks download length and SHA-256, then reads a downloaded npm package archive's regular files (refusing anything else), stages each beside the file it replaces with its permissions and `node --check`, then renames them into place, restoring the previous files if a rename fails. |
| `update/manifest.mjs` | Validates download metadata and selects the release notes and archive for an installed client. |
| `update/update.mjs` | `update [--check]` and the `client_update` notice: reads the instance's CLI release, downloads only from the saved instance and checks each sha256, has `update/files.mjs` replace the installation's own files, refreshes skill copies and checks the result. Only manual updates restart a running listener. |
| `update/version.mjs` | Identifies the running CLI and compares versions for diagnostics, updates and release checks. |

### Build and release

| Module | Responsibility |
| --- | --- |
| `build-constants.d.ts` | Declares the client version constant that `build/cli.mjs` defines in bundled clients, for the type check only. |
| `build/cli.mjs` | Bundles the launcher and client together. Builds the package, source archives, standalone downloads and skill. |
| `build/docs.mjs` | Builds the CLI and guides, then writes the release manifest before loading the API registry to generate `public/openapi.json`. |
| `build/documentation.mjs` | Maps guides to downloads, renders Markdown and rewrites links for `build/docs.mjs`. |
| `build/emoji-catalog.mjs` | Maintainer-only generator that turns a pinned Unicode 17 `emoji-test.txt` into the emoji catalog. |
| `build/ensure-server.mjs` | `prestart` check for source checkouts: rebuilds a missing, stale or incomplete server. |
| `build/fingerprint.mjs` | Hashes build inputs, outputs and optional test inputs for startup and verification, including in source ZIPs. |
| `build/frontend.mjs` | Bundles scripts and styles for the app and test fixtures. Two writers compress immutable assets, largest first. |
| `build/icons.mjs` | Generates the app, Apple, maskable and notification icons from `web/openrelay-mark.svg` (`npm run build:icons`). |
| `build/openapi.mjs` | Builds the OpenAPI document from the operation registry and the root OAuth and MCP operations. |
| `build/release-notes.mjs` | Agent-facing change notes per CLI release (`next` for unreleased changes) and the oldest CLI that still works fully. Build-only; no client ships it. |
| `build/release.mjs` | Generates the CLI release manifest (`public/openrelay-release.json`) with download sizes, SHA-256 checksums, supported versions and change notes. |
| `build/server.mjs` | `npm run build:server` after `check`: runs the docs build, icons and the frontend build, then bundles `src/index.ts` into `dist/server/worker.mjs`. |
| `build/source-bundle.mjs` | Bundles TypeScript exports in memory for OpenAPI generation and tests. Resolves paths from the repository root. |
| `package-server.py` | Checks the runtime allowlist and requires the launcher, worker, home page and at least one migration. Hashes the same bytes it adds to the reproducible archive in `dist/runtime/`. |

### Operator tools

| Module | Responsibility |
| --- | --- |
| `check-migrations.mjs` | Checks first-parent Git history and the index for edits, removals, renames, duplicate numbers or insertions before the latest migration. |
| `check-repository-assets.mjs` | Repository guard run in CI: scans staged git blobs and fails on oversize or disallowed asset files. |
| `owner-init.mjs` | Completes owner creation on a fresh deploy with the setup secret and returns a private sign-in link. |
| `setup-local.mjs` | Creates a private `.dev.vars` once. Loaded by the `--local` launcher in both source and prebuilt installs. |
| `smoke-docker.mjs` | Starts two containers on a disposable volume and checks that the original owner can sign in to the replacement. |
| `smoke-workspace.mjs` | Shared status, private files, discovery, setup and sign-in checks for both release formats. |
| `smoke-server-package.mjs` | Smoke test of the unpacked server release: checksum, verifier and boot with disposable storage. |
| `verify.mjs` | Runs lint, build, tests, packaging and smoke checks for the chosen scope. Fails if a selected suite or shard has no test files. Writes a report in `test-results/`. |
| `benchmark.py` | Optional [benchmark launcher](../tests/performance/README.md) for coordinating timed Node runs across linked Git worktrees on macOS and Linux. |

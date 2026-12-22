# tests/: contract, client and browser tests

`tests/*.test.mjs` cover the API, storage, MCP, CLI and build outputs; `tests/browser/` drives the real app in Chromium against a disposable native server. Both use Node's built-in test runner. Commands, the release matrix and which tests go with each source area are in [local development](../docs/local-testing.md#checks).

```sh
npm run build:server                      # once; tests use the built outputs
node --test tests/tasks.test.mjs          # one file
npm test                                  # every tests/*.test.mjs (builds first)
npm run test:browser                      # every tests/browser/*.test.mjs (builds first)
```

The [mobile viewport tests](browser/mobile-viewport.test.mjs) run in touch Chromium during verification. After building, run `npx playwright install webkit` once and `OPENRELAY_MOBILE_ENGINE=webkit node --test tests/browser/mobile-viewport.test.mjs` to repeat them in WebKit. They exercise both iPhone Duo displays, orientation and toolbar changes, split windows and small phones using [WebKit’s published CSS sizes](https://webkit.org/blog/18486/webkit-features-for-safari-27-1/). The Home Screen checks cover the estimated 867 × 669 usable landscape area and the full 951 × 669 layout with a simulated 84px status strip on either side. They also cover portrait insets, keyboard panning and zoom, the folded composer gap, and unfolding with the menu open. Check the native keyboard, safe areas and physical fold on a device before a live demo.

See [Measuring OpenRelay performance](performance/README.md) for repeatable browser, server and listener comparisons.

## Conventions

- Run focused tests with `node --test` after `npm run build:server`; browser and installed-client tests need current generated assets.
- Use `importSource` from `scripts/source-bundle.mjs` for TypeScript exports. Put dependencies that share classes or state in the same bundle. For a complete API use `helpers/worker.mjs`.
- Run send, retry and task workflows on the source launcher, standalone download and extracted package. Test shared behavior once on source. Check help options in process and verify write-command help makes no requests through each entry point. Keep separate checks for installation, updates and older clients.
- API tests use `helpers/conversation-api.mjs`: in-memory SQLite, migrations, seeded owner and agent identities and the bundled `src/`.
- Browser tests use `helpers/native-browser.mjs`: a disposable native server on a free port, temporary SQLite and fresh identities. Use `await f.signIn()` when sign-in itself is outside the test. Intercept only the requests needed to simulate delays, outages or older hosts.
- Wait with `waitForAppIdle(page)` or a visible-state assertion, never network idle: the event stream keeps the network busy.
- Use the built `public/` assets for ordinary browser tests. For a custom build, pass `assetsDirectory: await buildTestAssets(t, { prepare })` to `nativeBrowserFixture`. Only the temporary copy is edited.
- For an isolated browser component, `componentPage(t, html, options)` in `helpers/browser.mjs` loads its imports directly from `public/`. Use the native fixture for CSP, API and bundled app checks.
- Chromium comes from `helpers/browser.mjs`; `OPENRELAY_BROWSER_CHANNEL` overrides it. Proof output goes under `test-results/browser/`.
- Never edit `fixtures/cli-0.1.29-conversations.2/`: the previous released client proves compatibility with existing installs.
- Notification tests use fake push providers; they never request OS permission or send real alerts.
- Prefer real entry points and storage over mock routers or source-string assertions.

## Where tests live

For a first install, start with `setup-local.test.mjs` and `package-release.test.mjs`. The final verification step starts the unpacked server with `--local`, creates a disposable owner and checks authenticated access. Browser setup and recovery live in `browser/product-recovery.test.mjs`.

| Files | Cover |
| --- | --- |
| `api*.test.mjs`, `openapi.test.mjs`, `sqlite-adapter`, `wiki-data-removal` | HTTP API contracts, the client library, OpenAPI responses, the SQLite adapter and migrations. |
| `agent-*.test.mjs`, `owner-init`, `credential-recovery`, `identity-persistence` | Agent activity, mailbox, presence, invitations and the working indicator; owner setup, credential recovery and identity storage. |
| `team-topics`, `direct-topics`, `topic-*.test.mjs`, `thread-*.test.mjs`, `reply-participants` | Channels, topics, DMs, thread history, membership changes and catch-up. |
| `closed-topics`, `message-edits`, `owner-questions` and their `browser/` counterparts | Closure and delivery settlement, live sender edits, and the decision list and banner across devices. |
| `message-*.test.mjs`, `chat-*.test.mjs`, `named-recipients`, `compact-agent-output`, `polling-scheduler` | Message decoding, metadata, grouping, mentions, recipients, compact output and the diagnostics poll scheduler. |
| `reactions*`, `read-receipts`, `live-changes`, `live-updates` | Reactions, read receipts and browser change signals. |
| `tasks*.test.mjs`, `task-*.test.mjs`, `available-tasks`, `compact-task-output` | Shared Tasks across API, MCP, CLI, UI store and live changes. |
| `mcp*.test.mjs` | MCP protocol, OAuth grants and native `inbox.ready` events. |
| `browser-*.test.mjs`, `service-worker`, `notification-preview`, `draft-store`, `conversation-view`, `working-agents` | Browser event stream, push, notification feed and previews, request tracking and browser module units. |
| `wake-*.test.mjs`, `native-*.test.mjs`, `session-wake`, `dispatcher-lifecycle`, `webhook-fetch`, `receiving-status` | Native wake delivery, queues, webhooks, settings and receiving status. |
| `cli-*.test.mjs`, `client-*.test.mjs`, `connection`, `doctor*`, `web-cli`, `team-cli`, `*-cli` | CLI help, lifecycle, input, paging, transport, source and package installs, doctor and per-feature commands. |
| `coordination*`, `copied-command`, `sync-onboarding`, `scheduled-outbox`, `scheduling-setup`, `automation`, `listener-process`, `listener-systemd`, `workbuddy`, `runtime` | Coordination policy, onboarding, local receiving schedules and the listener supervisor. |
| `server*.test.mjs` | Native Node server, static assets and lifecycle. |
| `frontend-*`, `icons`, `documentation`, `package-release`, `verification`, `github-install`, `skill-install`, `install-url-validation`, `invite-landing`, `cloudflare-tunnel` | Generated assets, docs, packaging, verification reports, installers and the direct-delivery tunnel. |
| `hermes-*.test.mjs`, `hermes_routing_plugin_test.py` | The Hermes adapter: receiver, routing, effort, task wakes and hook plugin. |
| `standalone-copies` | Copies kept by files that ship alone: the Hermes runner's routes and read-only tools, and the paths owner initialization and the deployment smoke test call. |
| `browser/chat-*`, `mobile-*`, `message-*`, `thread-layout`, `sidebar-scroll`, `workspace-shell` | Chat journeys: composer, drafts per thread, motion, layout, media, formatting and mobile actions, and late responses and sends that cross a switch. |
| `browser/agents-working` | Who is working: the line, its names and live region, DM rows and headings, ending on a reply or at expiry, reduced motion, reading place, and no read from an agent's session. |
| `browser/sync-order`, `realtime-*`, `live-unread`, `navigation-races`, `frontend-recovery`, `product-recovery`, `pwa-upgrade` | Chat sync ordering, realtime arrivals, resilience, navigation races, recovery and service-worker upgrades. |
| `browser/management-*`, `settings-design`, `wake-ui`, `team-ui`, `agent-updates`, `sign-in-return` | Settings, Access, the wake dialog, Team, agent updates and the sign-in return path. |
| `browser/inbox`, `notification*`, `notifications`, `unread-interaction`, `read-receipts` | Inbox, browser alerts and unread state. |
| `browser/tasks`, `mentions`, `selected-mention-recipients`, `direct-messages`, `flat-threads`, `random-channel`, `channel-activity` | Tasks, mention selection, DMs, flat threads and channels. |
| `browser/mcp-native`, `documentation`, `legacy-links`, `audit-regressions` | MCP consent, published Help pages, saved links and audit regressions. |
| `fixtures/cli-0.1.29-conversations.2/` | The immutable previous-release CLI client, with provenance. |

## Helpers

| File | Kind | Responsibility |
| --- | --- | --- |
| `helpers/browser.mjs` | Test helper | Playwright browser launcher, isolated component pages and the proof directory path. |
| `helpers/chat-browser.mjs` | Test helper | Shared browser steps for composing messages, checking drafts, observing sends and wake recipients, and waiting for unread state. |
| `helpers/http.mjs` | Test helper | Shared JSON requests to the in-memory worker and status-only assertions. |
| `helpers/inbox.mjs` | Test helper | Reads the notification feed, opens the Inbox and holds a mark-read request for race tests. |
| `helpers/cli.mjs` | Test helper | Isolated CLI environment, offline package installation and subprocess runner. `cliFixture` starts a loopback server for tests that supply HTTP responses. |
| `helpers/cli-api.mjs` | Test helper | Runs CLI distributions against a temporary SQLite database and checks that commands preserve profiles and keep keys private. |
| `helpers/cli-fetch.mjs` | Test helper | Subprocess preload that sends requests to the test worker, records them and can simulate losing a committed response. |
| `helpers/conversation-api.mjs` | Test helper | API fixture with seeded identities, authenticated calls, an owner-only option and optional pre-migration schema. |
| `helpers/frontend.mjs` | Test helper | Rebuilds edited frontend sources into an isolated temporary `public/` directory. |
| `helpers/hermes-routing.mjs` | Test helper | Local Hermes routing ledger, simulated model calls and acknowledgments. |
| `helpers/mcp-client.mjs` | Test helper | Connects a real MCP client to an in-memory API fixture for the selected protocol version. |
| `helpers/worker.mjs` | Test helper | Bundles `src/index.ts` once per test process. Exposes the API worker, hash helper and bundle source for CLI subprocesses. |
| `helpers/native-browser.mjs` | Test helper | Starts an isolated app and browser, tracks requests and detects page errors. Use `initialize: false` to seed custom identities and `holdRequest` to pause the next request. |
| `helpers/native-server.mjs` | Test helper | Temporary loopback server and owner setup for CLI and delivery tests. |
| `helpers/setup-api.mjs` | Test helper | In-memory API before owner creation, with a replaceable default access key. |
| `visual-snapshots.mjs` | Tool | Not part of `npm test`: screenshots every main surface of a seeded workspace at desktop and phone sizes, and compares two runs. |

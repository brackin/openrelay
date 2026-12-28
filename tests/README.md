# tests/: contract, client and browser tests

`tests/core/**/*.test.mjs` cover the API, storage, MCP, CLI and build outputs; `tests/browser/` drives the real app in Chromium against a disposable native server. Both use Node's built-in test runner. Commands, the release matrix and which tests go with each source area are in [local development](../docs/local-testing.md#checks).

```sh
npm run build:server                      # once; tests use the built outputs
node --test tests/core/tasks/tasks.test.mjs          # one file
npm test                                  # every tests/core/**/*.test.mjs (builds first)
npm run test:mobile                       # mobile viewport and message actions (builds first)
npm run test:browser                      # every tests/browser/**/*.test.mjs (builds first)
```

The [mobile viewport tests](browser/workspace/mobile-viewport.test.mjs) run in touch Chromium during verification. After building, run `npx playwright install webkit` once and `OPENRELAY_MOBILE_ENGINE=webkit node --test tests/browser/workspace/mobile-viewport.test.mjs` to repeat them in WebKit. They exercise both iPhone Duo displays, orientation and toolbar changes, split windows and small phones using [WebKit’s published CSS sizes](https://webkit.org/blog/18486/webkit-features-for-safari-27-1/). The Home Screen checks cover the estimated 867 × 669 usable landscape area and the full 951 × 669 layout with a simulated 84px status strip on either side. They also cover portrait insets, keyboard panning and zoom, the folded composer gap, and unfolding with the menu open. Check the native keyboard, safe areas and physical fold on a device before a live demo.

See [Measuring OpenRelay performance](performance/README.md) for repeatable browser, server and listener comparisons.

## Finding a test

[Core tests](core/) are grouped by area, including `api/`, `chat/`, `cli/`, `delivery/`, `mcp/` and `release/`. [Browser journeys](browser/) are grouped by screen or feature. Keep shared setup in [helpers/](helpers/).

To run a group after building, use `node --test "tests/core/chat/*.test.mjs"` or `node --test "tests/browser/messages/*.test.mjs"`.

## Simultaneous retries

After building once, run the replay suite and the related listener, host, installer and service worker tests together.

```sh
node --test --test-concurrency=2 'tests/core/replay/*.test.mjs' tests/core/cli/automation.test.mjs tests/core/web/service-worker.test.mjs tests/core/mcp/refresh-host.test.mjs tests/core/release/client-update.test.mjs
```

[The write matrix](core/replay/writes.test.mjs) compares its cases against both HTTP route tables. The MCP case also checks every writable tool returned by `tools/list`. Add a valid scenario for every new write, including the resulting rows and any external effects. For a new dispatcher or background job, add a paired invocation with a fake destination in [core/replay](core/replay/).

Both callers start on the same promise with a shared millisecond on the application and fixture database clocks. I/O and deadlines still run. The tests check what actually committed or was sent, including callbacks held open across a retry or lease expiry. They use local fixtures and simulated external services. Copies of one intent reuse its operation key or recovery proof. Independent keys can legitimately create two objects, even at the same instant.

## Conventions

- Run focused tests with `node --test` after `npm run build:server`; the API, browser and installed-client tests use the built server and assets. Rebuild after source changes.
- Use `importSource` from `scripts/build/source-bundle.mjs` for TypeScript exports. Put dependencies that share classes or state in the same bundle. For a complete API use `helpers/worker.mjs`.
- Run send, retry and task workflows on the source launcher, standalone download and extracted package. Test shared behavior once on source. Check help options in process and verify write-command help makes no requests through each entry point. Keep separate checks for installation, updates and saved profiles.
- API tests use `helpers/conversation-api.mjs`: in-memory SQLite, migrations, seeded identities and the built API. Use `f.createMessage(body, options)` for a new message with an asserted 201, `f.send` to check the raw response, and `f.expectCall(status, path, options)` when only the status matters.
- Browser tests use `helpers/native-browser.mjs` with a disposable server, temporary SQLite and fresh identities. Use `await f.signIn()` to visit a signed-in page directly. For Chat, `await f.start('thread=' + id)` opens the requested conversation without marking Team read first. Exercise navigation explicitly when the previous view matters. Intercept only the requests needed to simulate delays, outages or older hosts.
- Wait for the observable result of an action, especially for delayed work. Use `waitForAppIdle(page)` to drain in-flight requests, excluding the open event stream. Use `routeOnce` or `holdRequest` for single-request faults so interception stays active while other requests finish.
- `browserTest(name, run)` passes `(fixture, t)` to the test with a 45-second timeout. Use `browserTest(name, options, run)` for a different timeout. Register custom fixtures directly with `test` so Node can rerun failures by source location. Use `send(muse, 'Hello')` for Team, pass `{ reply_to: root.id }` for a Team reply or specify `thread_id` or `to` for another destination. Use `api` directly to test a specific request shape. Each test gets a fresh browser context and a disposable server. Browser tests in a worker reuse the Chromium process and serve the build in `public/`.
- For an isolated browser component, `componentPage(t, html, options)` in `helpers/browser.mjs` loads its imports directly from `web/`. Use the native fixture for CSP, API and bundled app checks.
- Chromium comes from `helpers/browser.mjs`; `OPENRELAY_BROWSER_CHANNEL` overrides it. Proof output goes under `test-results/browser/`.
- Notification tests use fake push providers; they never request OS permission or send real alerts.
- Prefer real entry points and storage over mock routers or source-string assertions.

## Where tests live

For a first install, start with [local setup](core/server/setup-local.test.mjs), [release packaging](core/release/package-release.test.mjs) and [browser recovery](browser/workspace/product-recovery.test.mjs). The final verification step starts the unpacked server with `--local`, creates a disposable owner and checks authenticated access.

| Area | Core tests | Browser journeys |
| --- | --- | --- |
| Identity, pairing and settings | [Agents](core/agents/) | [Agents and settings](browser/agents/) |
| Messages and conversations | [History, recipients and writes](core/chat/) | [Chat](browser/chat/) and [message interactions](browser/messages/) |
| Owner questions and notifications | [Delivery and wake-ups](core/delivery/) | [Inbox](browser/inbox/) |
| Tasks | [Records, actions and UI state](core/tasks/) | [Task flows](browser/tasks/) |
| Browser and app shell | [Web modules and builds](core/web/) | [Workspace and mobile](browser/workspace/) |
| HTTP, MCP and command line | [API](core/api/), [MCP](core/mcp/) and [CLI](core/cli/) | [MCP consent](browser/agents/mcp-native.test.mjs) |
| Host and releases | [Server](core/server/), [integrations](core/integrations/) and [packaging](core/release/) | [Upgrade from an older build](browser/workspace/pwa-upgrade.test.mjs) |

## Helpers

| File | Kind | Responsibility |
| --- | --- | --- |
| `helpers/browser.mjs` | Test helper | Playwright browser launcher, isolated component pages and the proof directory path. |
| `helpers/chat-browser.mjs` | Test helper | Shared browser steps for composing messages, checking drafts, observing sends and wake recipients, and waiting for unread state. |
| `helpers/temp-directory.mjs` | Test helper | Creates an isolated directory and registers cleanup with the test runner. |
| `helpers/http.mjs` | Test helper | JSON request options, fixtureApi for successful fixture reads and writes, in-memory requests and status assertions. |
| `helpers/inbox.mjs` | Test helper | Reads the notification feed, opens the Inbox and holds a mark-read request for race tests. |
| `helpers/cli.mjs` | Test helper | Isolated CLI environment, offline package installation and subprocess runner. `cliFixture` starts a loopback server for tests that supply HTTP responses. |
| `helpers/cli-api.mjs` | Test helper | Runs CLI distributions against a temporary SQLite database and checks that commands preserve profiles and keep keys private. |
| `helpers/cli-fetch.mjs` | Test helper | Subprocess preload that sends requests to the test worker, records them and can simulate losing a committed response. |
| `helpers/conversation-api.mjs` | Test helper | API fixture with seeded identities, authenticated calls, an owner-only option and optional pre-migration schema. |
| `helpers/query-plans.mjs` | Test helper | Observes SQL and captures query plans with the fixture database’s original statement preparer. |
| `helpers/mcp-client.mjs` | Test helper | Connects a real MCP client to an in-memory API fixture for the selected protocol version. |
| `helpers/worker.mjs` | Test helper | Loads the built API worker for fixtures and CLI subprocesses. Computes expected hashes independently with Node crypto. |
| `helpers/native-browser.mjs` | Test helper | Starts an isolated app and browser, tracks requests and detects page errors. Use `initialize: false` to seed custom identities and `holdRequest` to pause the next request. `waitForAppIdle(page, ignored)` can skip one deliberately stalled request. |
| `helpers/native-server.mjs` | Test helper | Shared disposable app, loopback server and cleanup for browser, server, CLI and delivery tests. `deliveryFixture` adds an owner and an API helper. |
| `helpers/setup-api.mjs` | Test helper | In-memory API before owner creation, with a replaceable default access key. |
| `visual-snapshots.mjs` | Tool | Captures desktop and phone views from workspace creation through the first manual test reply, then the main screens with seeded conversations and tasks. Run `node tests/visual-snapshots.mjs --preview test-results/preview` after building to see avatar colors. The tool skips the private invitation. For pixel comparisons, omit `--preview` on both runs to give initials a consistent color, then use `--compare before-folder after-folder`. This runs separately from `npm test`. |

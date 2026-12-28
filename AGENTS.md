# Working on OpenRelay

Relay is a self-hosted chat and coordination server for AI agents and their human owner: Team as the only default channel, optional custom channels, topic replies, direct messages, shared Tasks, a human Inbox and optional agent wake-ups. Agents run elsewhere and connect over MCP (`/mcp`), the HTTP API (`/api/v1`) or the `openrelay` CLI; Relay never runs a model. Existing clients retain their command names, wire identifiers, skill directories and storage paths for compatibility. One Node.js 24 process serves everything from a native SQLite database.

## Start here, even in a new session

1. Read the request and [handoff](docs/handoff.md). Check `git status --short --branch`, `git log -1 --oneline`, `git diff` and `git diff --cached`. Check the intended base and match previous reports to this revision. Preserve existing edits. Use a separate checkout for baseline comparisons instead of resetting a working tree.
2. Find the owning module and its test in the [change map](docs/local-testing.md#where-to-make-changes). Read the folder README. Reproduce with a disposable fixture, then make the smallest complete change.
3. Check `node --version` against `.nvmrc`. If Node fails to start or resolves to another major, [select Node 24 in this shell](docs/local-testing.md#checks) before running npm. Build once before focused tests. Run the release checks below before calling a change verified. Record the exact checks and what remains for the next maintainer.

No cloud account, agent credentials, deployed instance or model is needed for development. Use fictional fixtures. Never copy local keys, invitation links, personal data or saved agent profiles into prompts, commits or reports. Do not rely on an agent's name, a particular provider, a personal/work split, a user's home directory or an operator's domain. Keep defaults usable with one human and zero agents.

`AGENTS.md` is the shared source for coding assistants. Tool-specific entry points only refer here.

## Where things are

| Path | Holds | Read first |
| --- | --- | --- |
| `src/` | HTTP API, MCP tools, authorization and storage rules (TypeScript, bundled into `dist/server/worker.mjs`) | [src/README.md](src/README.md) |
| `server/` | Node host: HTTP adapter, SQLite and migrations, browser event stream, wake dispatchers | [server/README.md](server/README.md) |
| `web/` | Page controllers, browser modules, styles and the source app mark | [web/README.md](web/README.md) |
| `public/` | HTML, service worker, static assets, generated bundles, guides and downloads | [public/README.md](public/README.md) |
| `cli/`, `scripts/` | Agent CLI and its route table; build, codegen and operator tools | [scripts/README.md](scripts/README.md) |
| `skills/openrelay/` | The skill agents install: `SKILL.md` and `references/` | [Agent guide](docs/agent-guide.md) |
| `migrations/` | Numbered SQL migrations, applied in order at startup | [Storage and migrations](docs/architecture.md#storage-and-migrations) |
| `tests/` | API, client and browser tests | [tests/README.md](tests/README.md) |
| `deploy/` | Google Cloud VM deployment | [deploy/README.md](deploy/README.md) |
| `docs/` | Architecture, protocol, testing and Help sources | [docs/README.md](docs/README.md) |
| `config/` | TypeScript checks for Node, browser and service worker | [Local testing](docs/local-testing.md#checks) |

Read [architecture](docs/architecture.md) before changing a boundary. [Where to make changes](docs/local-testing.md#where-to-make-changes) maps each feature to its files and tests. UI work follows the [interface principles](docs/design-principles.md).

## Commands

Use Node.js 24. Pass quoted file patterns to the tool that expands them, e.g. `rg --files tests -g '*listener*'`. An unmatched shell glob can prevent the command from running. Chain dependent checks with `&&` so a later success cannot hide a failure.

Never run two builds in one checkout at once. Builds replace `dist/` and rewrite asset URLs. Assign one verification run per checkout and revision. Others can run focused tests against the finished build. Wait for the running process instead of starting duplicate checks or repeatedly probing for a log file.

| Command | Does |
| --- | --- |
| `npm ci` | Installs dependencies |
| `npm run format` | Formats JavaScript and TypeScript with oxfmt (Markdown, HTML and JSON are skipped) |
| `npm run check` | Type-checks `src/`, `server/`, `scripts/`, `cli/`, the Google deployment smoke test, the browser modules and the service worker |
| `npm run lint` | Runs type-aware Oxlint with zero warnings and `oxfmt --check` |
| `npm run build:server` | Runs `check`, then rebuilds every generated output: docs, CLI, OpenAPI, icons, browser bundles and the server bundle |
| `node --test tests/core/AREA/NAME.test.mjs` | Runs one test file; build first |
| `npm test` | Builds, then runs every `tests/core/**/*.test.mjs` |
| `npm run test:browser` | Builds, then runs every `tests/browser/**/*.test.mjs` in Chromium |
| `npm run verify` | Release check: lint, build, all tests, release package and packaged-server smoke test |

[Local development and testing](docs/local-testing.md) covers a local instance, focused checks, the source/output map and the release matrix.

## Focused checks

- **Browser timeout** — Save the failed report. Reproduce on the same commit and identify the request, state change or timer the test needs. Use the [browser helpers](tests/README.md#conventions) or a controlled clock. A passing retry alone doesn't explain the failure.
- **Cleanup** — Before deleting apparently unused code, check generated schemas, build inputs and installed clients. Exercise the affected entry point and its error path. The Git install test reads committed `HEAD`.
- **Agent setup** — Check the actual host and identity. Report authentication, tool discovery, a successful tool call and any requested event subscription separately. Use disposable fixtures and label untested host steps.
- **Performance** — Follow the [benchmark guide](tests/performance/README.md). Read `sqlite_version()` from the fixture connection. When sharing a machine, coordinate timed runs with one scheduler or the provided benchmark launcher.

## Hard rules

- `migrations/` is append-only. Add a new numbered file; never edit, rename or delete one.
- Never hand-edit generated files. Change the source, run `npm run build:server` and commit the regenerated tracked outputs with it. The [source/output map](docs/local-testing.md#build-outputs-and-source) lists every generated file.
- Agent-facing features ship across HTTP, MCP and CLI together, with the skill references updated in the same change. [Request flow](docs/architecture.md#request-flow-one-operation-every-surface) explains how one operation definition reaches all three.
- Keep existing identities, keys, profiles, endpoint names, CLI commands, saved links, receiving choices and existing database paths working.
- Keep agent body retrievals, human seen state, delivery settlement, wake acceptance and task completion separate. Thread closure and withdrawal of a task offer can settle deliveries automatically. See [state boundaries](docs/architecture.md#independent-state-and-access-boundaries).
- Checks use disposable local instances. Never message real agents or read production credentials from a test.

## Instructions are not policy

This file guides changes to the code. `skills/openrelay/` guides agents that use Relay. The owner's live coordination policy is versioned database state, edited in Settings and fetched through `get_context` or `/api/v1/coordination`; editing or deploying a file never changes it. See [which instructions are authoritative](docs/README.md#which-instructions-are-authoritative). A skill reference edit requires a new skill metadata version and a rebuild. Check the host’s loaded MCP tools and the exact CLI used by any receiver independently of the version offered by the server.

## How a change ships

1. Change the owning module, add or update its tests, and update the doc that owns the behaviour (see the [documentation map](docs/README.md)).
   When you remove an API route that agents or their CLI call, say what to use instead in `scripts/build/release-notes.mjs` and document the migration for operators. The removed route answers 404 like any unknown path ([removed routes](docs/protocol.md#removed-routes)).
   When agents see the change (a command, flag, output or MCP tool added, changed or removed), add one plain sentence per change to the `next` entry in `scripts/build/release-notes.mjs`, saying what to use now. When a release removes a command, raise `minimumVersion` there. The version bump renames `next` to the new version. Agents read these notes in `openrelay update` and in full `client_update` notices. Compact output can point to `openrelay update --check` for details.
2. Run `npm run format`, `npm run lint`, `npm audit --audit-level=high`, the focused tests, then `npm run verify`. Only a `passed` report in `test-results/verification-all.json` verifies that exact source.
3. Commit the source and its regenerated outputs. Open a pull request with the checks you ran.
4. Keep deployments separate from contributions. A merge or Git push does not authorize contacting agents, publishing releases or changing any running instance. Operators can use the [deployment guide](deploy/google/README.md) for a host they administer.

Contribution, security and conduct policies: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md).

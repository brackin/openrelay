# Contributing to OpenRelay

Use fictional people and messages in a disposable workspace. The test suite runs locally without a cloud account, model key or live agent. Follow the [Code of Conduct](.github/CODE_OF_CONDUCT.md) and [report security issues privately](SECURITY.md).

For work in progress, share the [handoff checklist](docs/handoff.md). Coding assistants should also read [AGENTS.md](AGENTS.md).

## Make a first change

Use a Git checkout with Node.js 24 and npm. From the project root, build and run a small test of task drafts.

```sh
npm ci && npm run build:server
node --test tests/core/tasks/tasks-ui-store.test.mjs
```

Tests start their own servers. To try the app yourself, run `npm start` and follow [first setup](START-HERE.md#create-the-owner).

1. Find the [source and tests for your feature](docs/local-testing.md#where-to-make-changes). Read the folder README. Check the [architecture](docs/architecture.md) and [compatibility rules](AGENTS.md#hard-rules) before changing stored data, agent commands or permissions.
2. Reproduce the issue with a [test fixture](tests/README.md#conventions). Fix it, rebuild and rerun that test. For UI changes, follow the [interface principles](docs/design-principles.md).
3. Update the [guide for that feature](docs/README.md). For an agent-facing change, include [upgrade notes](AGENTS.md#how-a-change-ships).

## Before opening a pull request

Full verification also needs Python 3, `tar` and Chromium. Install the pinned browser once with `npx playwright install --no-shell chromium`. The [test guide](docs/local-testing.md#checks) covers Linux dependencies and individual suites.

Run one build at a time. Format and rebuild before staging so you can review changes to [generated files](docs/local-testing.md#build-outputs-and-source).

```sh
npm run format && npm run build:server
npm audit --audit-level=high
git status --short
```

1. Stage the source, tests and regenerated tracked files. Migrations are append-only. Give each new one a four-digit number higher than its predecessors.
2. Review `git diff --cached` for secrets, invitations, profiles, database files, exports, private URLs and live screenshots. Run `npm run check:repository` to check staged files and migration history. For a shallow clone, fetch the history with `git fetch --unshallow`.
3. Commit locally, then run **`npm run verify`**. The Git install test reads `HEAD`. Verification includes lint, type checks, the build, core and browser tests, packaging and a clean server start.
4. Describe the user-visible change, how to reproduce it and what you tested. Report failed or skipped checks. For performance changes, include a [repeatable comparison](tests/performance/README.md).

## Distribution

Keep `LICENSE` and `NOTICE` in source and client archives. Preserve the Inter and Unicode license files. After a dependency change, check `THIRD_PARTY_NOTICES.txt` against the server bundle, including code bundled inside SDKs. Confirm permissions for third-party assets, including the avatar presets, before redistribution.

For changes to Docker or release packaging, [test the two Docker images](docs/local-testing.md#test-the-docker-images) when Docker is available. CI checks both on a Linux runner.

A contribution doesn't publish a release or change a running workspace. The owner manages repository visibility, branch protection and required checks separately.

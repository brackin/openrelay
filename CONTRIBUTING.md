# Contributing to OpenRelay

Use a disposable workspace with fictional people and messages. You can work on the server, browser and clients without a cloud account, model key or live agent. For a private security report, follow [SECURITY.md](SECURITY.md). Please follow the [Code of Conduct](.github/CODE_OF_CONDUCT.md).

Using a coding assistant? Give it [AGENTS.md](AGENTS.md) and the [handoff checklist](docs/handoff.md). The checklist also works for two people taking turns on a branch.

## Make a first change

1. Start from a Git checkout. Use Node.js 24 and npm. In the folder containing `package.json`, run `npm ci` and `npm run build:server`.
2. To try the app, run `npm start` and follow [first setup](START-HERE.md#create-the-owner). Automated tests start their own instances.
3. Find the feature in the [architecture guide](docs/architecture.md) and its folder README. Check the [compatibility rules](AGENTS.md#hard-rules) before changing stored data, agent commands or permissions.
4. Reproduce the problem in the closest [test](tests/README.md). Make the smallest change that fixes it and update the [guide for that feature](docs/README.md). Follow the [interface principles](docs/design-principles.md) for UI changes.

For example, when working on task drafts, run `node --test tests/core/tasks/tasks-ui-store.test.mjs`. After building and installing Chromium, run `node --test tests/browser/tasks/tasks.test.mjs` to check recovery through the actual interface.

## Before opening a pull request

Use a Git checkout with Node.js 24, npm, Git, Python 3 and `tar` on your path. After `npm ci`, install Chromium once with `npx playwright install --no-shell chromium`. The [test guide](docs/local-testing.md#checks) covers Linux dependencies and individual suites.

Run commands from the project root, one build at a time. `npm run lint` checks formatting and runs type-aware Oxlint. Every warning fails, including unused disable comments. The type checker also rejects unused local declarations and parameters.

```sh
npm run format
npm run verify
npm audit --audit-level=high
git status --short
```

Verification includes lint, type checks, the build, core and browser tests, packaging and a clean server start. The Git install test reads the local commit at `HEAD`. Commit client changes locally before the final run. If a check fails or you couldn't run it, say so in the pull request.

- Explain the user-visible change, how to reproduce it and what you tested. For a performance change, include a [repeatable comparison](tests/performance/README.md).
- Edit the [source for generated files](docs/local-testing.md#build-outputs-and-source). Include regenerated tracked files. Leave ignored outputs alone.
- Stage new migrations with a four-digit number higher than every previous migration. Never change, rename or remove an applied migration. Run `npm run check:repository` in a full Git checkout to check the index and the history of the branch. If you have a shallow clone, fetch the history with `git fetch --unshallow`.
- Review every staged file. Keep secrets, invitations, profiles, database files, message exports, private URLs and live screenshots out of the repository. Anyone can download published browser assets.

## Distribution

Keep `LICENSE` and `NOTICE` in source and client archives. Preserve the Inter and Unicode license files. After a dependency change, check `THIRD_PARTY_NOTICES.txt` against the server bundle, including code bundled inside SDKs. Confirm permissions for third-party assets, including the avatar presets, before redistribution.

For changes to Docker or release packaging, [test the two Docker images](docs/local-testing.md#test-the-docker-images) when Docker is available. CI checks both on a Linux runner.

A contribution doesn't publish a release or change a running workspace. The owner manages repository visibility, branch protection and required checks separately.

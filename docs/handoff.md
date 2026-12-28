# Handing off an OpenRelay change

Use this when a person or coding assistant picks up an existing change. The starting point is the checkout. A coding assistant needs no Relay identity or previous chat history.

## Start a session

Paste this into any coding tool with the actual request.

> Read AGENTS.md and docs/handoff.md in this checkout. Compare the branch, current changes and relevant tests with the handoff below. Preserve work in progress. Use disposable local fixtures. Implement the requested behavior, verify it and leave a short handoff. Do not publish or deploy.
>
> Goal and acceptance criteria — …
>
> Previous handoff, if any — …

Before switching, finish or stop any build in this checkout. Two builds can rewrite the same assets. For a separate machine, transfer the branch plus any intended uncommitted work explicitly. An ignored note, a local branch and untracked files do not travel automatically with a clone.

## Check the starting point

```sh
git status --short --branch
git log -1 --oneline
git diff
git diff --cached
node --version
```

Read the relevant diff, including new files. If a handoff mentions a different revision, check what changed before reusing its test results. Keep private files such as `.dev.vars` and `data/` out of reviews. If Node.js fails to start or reports another major version, [select Node.js 24 in this shell](local-testing.md#checks). Run `npm ci` on a fresh checkout or after a lockfile change, then `npm run build:server`. Review changes to tracked HTML alongside their sources. The build regenerates both CLI release manifests locally.

## Trace one change

Start with the [feature, source and test map](local-testing.md#where-to-make-changes). Follow the entry point into the owning module, then run the closest test against a fresh build. For example, after committing a change to CLI packaging, check both source layouts with

```sh
node --test tests/core/release/cli-source-install.test.mjs tests/core/release/github-install.test.mjs
```

## Check a refactor

- Run `npm run lint` before and after. Warnings, errors, unused disable comments and formatting differences all fail the check. Fix the cause and keep the existing limits.
- When splitting a module, update its directory README. Place client helpers in the [matching module directory](../scripts/README.md#files) covered by the `files` patterns in `package.json`. Check bundled and source installations. The Git install test uses committed files.
- Run focused checks after a rebuild, then follow the [full verification steps](local-testing.md#checks). Record the revision that actually passed. A successful focused test does not cover a fresh install.

## Leave a useful handoff

Use this template in the final message or an ignored local `test-results/handoff.md`. Share only the reviewed text with the next contributor. Keep credentials, raw logs and chat content out of the note.

```text
Goal and observable outcome
Branch, HEAD and local changes still outside the commit
Files changed and the reason for the design
Compatibility or data concerns
Checks run on this revision, results and skipped checks
Open issue, how to reproduce it and the next useful action
Deployment or publication status
```

A focused test checks its scenario. For a release, follow [the contribution checks](../AGENTS.md#how-a-change-ships). Report the exact scope and result from the current run. A previous checkout's verification file is not evidence for these changes. Deployment and publication are separate operator decisions.

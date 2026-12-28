# Handing off an OpenRelay change

Use this checklist when someone takes over a branch. No Relay account or chat history is needed.

## Start a session

Share the goal, acceptance criteria and [handoff notes](#leave-a-useful-handoff). For a coding assistant, include [AGENTS.md](../AGENTS.md). Finish or stop the current build before another contributor uses the same checkout. A clone omits local branches, uncommitted edits and ignored files.

## Check the starting point

```sh
git status --short --branch
git log -1 --oneline
git diff
git diff --cached
node --version
```

Compare the branch and commit with the handoff. Preserve edits and review new files separately because `git diff` skips untracked files. Keep `.dev.vars` and `data/` private.

[Select Node.js 24](local-testing.md#checks). Run `npm ci` on a fresh checkout or after a lockfile change. Run `npm run build:server` before focused tests and review any regenerated HTML alongside its source.

## Trace one change

Find the [source and tests for your feature](local-testing.md#where-to-make-changes). For example, after committing a CLI packaging change, check the package file list and an offline install from Git. The install uses `HEAD`.

```sh
node --test tests/core/release/cli-source-install.test.mjs tests/core/release/github-install.test.mjs
```

## Check a refactor

- Run `npm run lint` before and after. Fix warnings and remove unused disable comments.
- Update the directory README when splitting a module. Put client helpers in a [shipped directory](../scripts/README.md#files) covered by `files` in `package.json`. Check bundled and source installations.
- Rebuild, repeat the focused tests and follow the [full verification steps](local-testing.md#checks). Record the exact revision and any checks still outstanding.

## Leave a useful handoff

Send the next contributor a short note or save it locally in `test-results/handoff.md` (ignored by Git). Exclude credentials, raw logs and chat content.

```text
Goal and observable outcome
Branch, HEAD and local changes still outside the commit
Files changed and the reason for the design
Compatibility or data concerns
Checks run on this revision, results and skipped checks
Open issue, how to reproduce it and the next useful action
Deployment or publication status
```

Follow the [contribution checks](../AGENTS.md#how-a-change-ships) before shipping. Deployment and publication are separate operator decisions.

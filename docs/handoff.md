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
git diff --stat
git diff --cached --stat
node --version
```

Read the relevant diff, including new files. If a handoff mentions a different revision, check what changed before reusing its test results. Keep private files such as `.dev.vars` and `data/` out of reviews. Use Node.js 24. Run `npm ci` on a fresh checkout or after a lockfile change, then `npm run build:server`. Review changes to tracked HTML alongside their sources. The build regenerates both CLI release manifests locally.

## Trace one change

| Behavior | Start reading | Focused check after building |
| --- | --- | --- |
| First launch, sign-in, saved key | [Host](../server/README.md), [sign-in](../web/app.js) | `node --test tests/core/server/setup-local.test.mjs tests/browser/workspace/product-recovery.test.mjs` |
| Reply recipients or delivery | [Reply audience](../src/messages/reply-audience.ts), [state boundaries](architecture.md#independent-state-and-access-boundaries) | `node --test tests/core/chat/message-routing.test.mjs tests/core/chat/reply-participants.test.mjs` |
| Shared instructions and new agents | [Editor](../web/settings/shared-instructions.js), [policy](../src/agents/coordination.ts) | `node --test tests/core/agents/coordination.test.mjs tests/browser/agents/first-agent.test.mjs` |
| Setup, invitations and agent settings | [Connection](../web/settings/agent-connection.js), [agent details](../web/settings/agent-details.js), [session](../web/settings/settings-session.js) | `node --test tests/browser/agents/first-agent.test.mjs tests/browser/workspace/management-races.test.mjs` |
| In-chat task cards | [Rendering](../web/tasks/task-cards.js), [refresh and retry](../web/tasks/task-refresh.js) | `node --test tests/core/tasks/task-refresh.test.mjs tests/browser/tasks/tasks.test.mjs` |
| CLI sends, edits and replies | [Commands](../scripts/cli-messages.mjs), [session setup](../scripts/cli-session.mjs) | `node --test tests/core/cli/cli-conversation-actions.test.mjs tests/core/release/standalone-copies.test.mjs` |
| MCP wake-ups | [Subscriptions](../server/mcp-events.mjs), [delivery](../server/mcp-event-delivery.mjs), [protocol](../server/mcp-event-protocol.mjs) | `node --test tests/core/mcp/mcp-events-service.test.mjs tests/core/mcp/mcp-events-protocol.test.mjs` |
| Agent client installation | [Build tools](../scripts/README.md), [client reference](../skills/openrelay/references/installation.md) | `node --test tests/core/release/cli-source-install.test.mjs` |
| Help, repository instructions or downloads | [Docs index](README.md), [build outputs](local-testing.md#build-outputs-and-source) | `node --test tests/core/release/documentation.test.mjs` |

For other changes use the [full change map](local-testing.md#where-to-make-changes). Browser tests need Chromium and loopback access. See [test prerequisites](local-testing.md#checks). Use the shipped test helpers instead of an operator's instance. Fix the source of generated files and rebuild. Do not overwrite a workspace's saved instructions to change defaults.

## Check a refactor

- Run `npm run lint` before and after. Compare the affected rules and files. The command can succeed with warnings.
- When splitting a module, update its directory README. For a new client helper, check `package.json` → `files` and test both bundled and source installations. The source installation check uses committed files.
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

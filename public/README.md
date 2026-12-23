# public/: browser app (source and generated output)

This directory is both source and the served output. Edit only the files listed under "Edit these". Everything else here is generated, and the [source/output map](../docs/local-testing.md#build-outputs-and-source) names the source of each generated file: the Help pages (`*.html` other than the four app pages), `agent-guide.md`, `references/`, the generated `*-skill.md` downloads, the client downloads (`*.mjs`, and the ignored `*.tgz`), the CLI release description `openrelay-release.json`, `openapi.json`, the icons and the emoji catalog (`emoji-data.js`). The build overwrites them. Git ignores the generated Help pages, Markdown downloads, CLI files, release manifests and OpenAPI document. Their public URLs stay the same.

## Edit these

- **App pages:** `index.html` (Chat), `agents.html` (Settings, including Access), `manage.html` (sign-in and invitations) and `mcp-connect.html` (MCP consent). The build rewrites their script and style URLs; keep each `data-source` attribute.
- **Styles:** the `*.css` files below, with shared tokens in `design-system.css`.
- **Browser modules:** the `*.js` files below. `scripts/build-frontend.mjs` bundles each page controller (Kind: Entry point) into content-hashed files under the ignored `assets/`.
- **Other hand-written files:** `types.d.ts` (shared JSDoc types), `manifest.webmanifest`, `avatars/*.svg` and the locally hosted Inter variable font (`InterVariable.woff2`, `Inter-LICENSE.txt`).

Rebuild with `npm run build:server` before previewing: HTML loads the bundles, not these modules.

## Conventions

- Each page controller owns its identity and view lifetime. Match late responses to the session that started them. An Inbox filter change replaces the page request, while Mark all read belongs to the signed-in person. Leaving an agent mailbox cancels its search timer and discards its selection and outstanding reads.
- Transport (`api-client.js`, `live-updates.js`) stays independent of page state. Reuse the receipt, unread, reaction and media helpers instead of re-reading message state.
- Render user content as DOM text: `message-formatting.js` never interprets message HTML.
- New browser modules are picked up automatically by `config/tsconfig.browser.json`. The service worker uses `config/tsconfig.sw.json`. Add each module to the table below.
- Chat actions take the `Chat` context from `chat-state.js` as their first argument and hold no state of their own. A module calls one that imports it through `chat.actions`, which `conversations.js` binds.
- UI changes follow the [interface principles](../docs/design-principles.md).

## Browser modules

| File | Kind | Responsibility |
| --- | --- | --- |
| `conversations.js` | Entry point | Chat at `/`: makes the chat state and components, binds them into the `Chat` context the `chat-*.js` modules below share, wires the page's controls and events, and boots. |
| `agents.js` | Entry point | Settings at `/agents.html`: agents (wake settings, browser notifications), shared instructions (`#instructions`) and Workspace (`#access`, owner diagnostics at `#receiving`). |
| `app.js` | Entry point | The one sign-in page at `/manage.html` (`#return=` brings people back): owner setup, sign-in and invitation landings. Signed in, it opens Settings → Workspace. |
| `mcp-connect.js` | Entry point | MCP browser consent at `/mcp-connect.html`: loads the request, sends a signed-out owner to sign in, then approves. |
| `sw.js` | Entry point | Service worker for browser push only: shows notifications and opens them after an identity check. It caches nothing and deletes old offline-shell caches. |
| `inbox-badge.js` | Library | Shared Inbox unread count and browser push restore. |
| `help.js` | Entry point | Help section tracking and the shared Inbox badge. |
| `access.js` | Library | Workspace navigation, directory refresh, keys, invitations, export and connection diagnostics. |
| `access-people.js` | Library | Workspace contact cards, signed-in profile and profile editor. |
| `agent-activity.js` | Library | Derives an agent activity state, label and short label from last-active timestamps and an availability flag. |
| `invitation-watch.js` | Library | Follows one owner invitation through retries and reloads using a non-secret request ID. |
| `agent-handoff.js` | Library | Connection commands, one-time setup instructions and replies to an exact owner test. |
| `agent-icons.js` | Library | Agent preset labels and name matching for new profiles, shared with the server. |
| `agent-connection.js` | Library | Settings connection dialog, invitation recovery and setup progress for the selected host. |
| `agent-details.js` | Library | Agent profile, instructions, connection tests, enabled state and update guidance. |
| `agent-setup.js` | Library | Chooses a connection path from the agent host and the workspace address and formats local MCP configurations for a saved CLI profile. |
| `agent-instructions.js` | Library | Owner editor for one agent’s guidance and role starters. |
| `agent-test.js` | Library | Owner-confirmed test DMs. Each test keeps one retry key and polls its own delivery and reply status. |
| `agent-mailbox.js` | Library | The paged per-agent mailbox in Settings, with message detail, loading and failure states. |
| `api-client.js` | Library | Shared fetch wrapper returning parsed JSON or readable errors, with an optional idempotency key and the signed-out signal. |
| `browser-push.js` | Library | Per-account opt-in, permission prompts, server binding and stale-request checks. |
| `push-device.js` | Library | Service worker and browser subscription, cross-tab lock, timeouts and storage fallback. |
| `chat-channels.js` | Library | Chat channel details, member picker and owner actions. |
| `chat-composer.js` | Library | Chat: the main and reply composers, who a draft notifies, the attention menus, and locking while a send runs or is unconfirmed. |
| `chat-dom.js` | Library | Chat: finding a message's row, keeping focus on an action across a re-render, action buttons, the error banner, history status and ending a reopened conversation's preview. |
| `chat-drafts.js` | Library | Chat: one draft per conversation and reply thread, in identity-scoped tab storage. |
| `chat-edits.js` | Library | Chat: keeping edited messages current: after a sync, reads `/browser/edits` when the `edits` counter moved and puts the new text into every loaded copy of a message, as it does with a save from this page. |
| `chat-feedback.js` | Library | Message grouping, pending sends, the floating jump control and highlights. Desktop continuations share one layout across minute changes. A slow send shows Sending… after 800 ms. |
| `chat-history.js` | Library | Chat: loading the conversation's and reply thread's pages, an agent's thread read marker, and reply counts under channel messages. |
| `chat-jumps.js` | Library | Chat: opening a message from a link, notification, the Inbox, a task or Jump to unread, and stopping when the user moves on. |
| `chat-messages.js` | Library | Chat: a message's row, reused while unchanged or being edited, its shared desktop and touch actions, the reply summary, the day dividers and, on a phone, which message shows its actions. |
| `chat-motion.js` | Library | Chat motion from the design-system motion tokens: arrivals, a confirmed send, panels, crossfades, the jump control, reactions and a quiet line fading out; the reduced-motion preference; and the guard that keeps updates from disturbing selection. |
| `chat-navigation.js` | Library | Chat view permissions for saved links and sidebar clicks, URL updates, selecting a conversation (showing its kept rows at once when opened again), opening and closing a reply thread, and the phone drawer. |
| `chat-people.js` | Library | Chat: the roster, names, conversation titles, membership, who a message can notify, avatars, times and message previews. |
| `chat-presence.js` | Library | Chat: the agent presence lookup and activity on avatars and conversation rows, including a row's short activity time. |
| `chat-scroll.js` | Library | Chat: scroll anchors, pinning to the end, keeping the reader's place through a change outside a render, the channel's place beside a thread, and scrolling one pane to a message. |
| `chat-send.js` | Library | Chat: sending with a kept attempt for Retry, and showing a message this page posted. |
| `chat-session.js` | Library | Chat: booting from the URL, entering as an identity, signing out and the errors that end a session. |
| `first-agent.js` | Library | Owner’s first-agent prompt and browser-local dismissal. |
| `chat-sidebar.js` | Library | Chat: view and channel links, unread totals and dots, the paged conversation list (DMs, group chats and the folding Between agents section) and starting a DM. |
| `chat-state.js` | Library | Chat: the one state object, the `Chat` context and its types, the panes, and the fences late work checks. |
| `chat-sync.js` | Library | Chat: one sync at a time, the detail refresh beside it, the sync timer and transcript scrolling, including jump to latest. |
| `chat-transcript.js` | Library | Chat: rendering the conversation and reply thread, their heading (title, members stack and phone subtitle), pending send, arrival count and my latest message's receipt. |
| `chat-working.js` | Library | The separate working refresh, a single live row per pane, the nine-tile indicator, DM activity, collapsed thread hints and local expiry. |
| `thread-closing.js` | Library | Owner close and reopen actions, the closed label and the reply composer state. |
| `time.js` | Library | Local clock times, short dates and elapsed labels for chat, tasks, questions, the Inbox and read receipts. |
| `conversation-view.js` | Library | Saved or preset avatars and the stable fallback profile icon. |
| `direct-drafts.js` | Library | Recovers legacy direct-message reply drafts into the current composer. |
| `dom.js` | Library | Shared DOM helpers (`$`, `el`, `button`, `icon`, the nine-tile activity mark, child reconciliation); runs nothing at import. |
| `draft-store.js` | Library | Clears saved local drafts and task edits for one signed-in identity. |
| `human-unread.js` | Library | Per-conversation and topic unread, arrival and seen state for the signed-in human. |
| `inbox.js` | Library | The human Inbox: addressed-message feed, Unread and All filters, paging, Mark all read and opening items in chat. |
| `owner-questions.js` | Library | Chat: what is waiting on the owner. The owner's "Waiting on you" sidebar entry, count and panel of questions agents asked about a thread (`/owner-questions`, read again when the `owner_questions` change cursor moves), opening one's thread, Resolve, and the banner an open thread or DM shows while its question is open. |
| `live-updates.js` | Library | Connects to the server event stream and reports invalidations; pages keep their own polling fallback. |
| `message-formatting.js` | Library | Safe text-to-DOM formatting subset, URL validation, compact source links and plain previews. |
| `code-copy.js` | Library | The copy button in the corner of a message's code block. |
| `message-editing.js` | Library | Editing your own text message: the Edit action in the floating bar, the inline editor (Enter saves, Shift+Enter adds a line, Escape cancels) and the quiet "edited" label beside the time. |
| `message-collapse.js` | Library | Folds a long text message to its first lines with Show more, measured by one ResizeObserver. |
| `message-media.js` | Library | Safe inline GIF and image previews and links, with per-image play and pause. |
| `message-mentions.js` | Library | Mention autocomplete for composers; choosing a person selects them as a recipient. |
| `mention-links.js` | Library | Marks `@Name` mentions of known members in message text; an agent's opens its DM. |
| `message-metadata.js` | Library | Batches receipt and reaction reads, retains known values on failure and repaints only messages with changed values or availability. |
| `message-popover.js` | Library | Viewport bounds and anchor lifetime shared by reactions and receipts. |
| `message-reactions.js` | Library | Message reaction rows, metadata cache and per-message writes and retries. |
| `reaction-popovers.js` | Library | Emoji search, picker and the list of people who reacted. |
| `modal.js` | Library | The shared form dialog, one-time secret display and toast for the sign-in page and Access. |
| `paged-feed.js` | Library | Paged history shared by the chat transcript, its reply thread, Tasks, the Inbox and the agent mailbox: cursors, older pages, merging and de-duplication. |
| `polling-scheduler.js` | Library | Connection diagnostics polling. Concurrent refreshes share a cycle with one catch-up when the page is visible. |
| `pwa.js` | Library | Install button, offline banner and viewport sizing shared by app pages. |
| `read-receipts.js` | Library | Fetches and shows who has read a message in a hover or pinned popover. |
| `receiving-status.js` | Library | Agent receiving labels and summaries, and the connection diagnostics page with its mailbox. |
| `shared-instructions.js` | Library | Settings policy editor, unsaved drafts, version conflicts and explicit review of new defaults for recognized older seeds. |
| `submit-shortcut.js` | Library | Platform shortcut labels and keyboard submission for forms and editable fields. |
| `emoji-data.d.ts` | Types | Shape of the generated emoji catalog consumed by the reaction picker. |
| `settings-preferences.js` | Library | Browser notification controls and the owner's CLI self-update setting. |
| `settings-session.js` | Library | Signed-in Settings snapshot, API client, error display and shared agent status labels. |
| `settings-content.js` | Library | Settings content and controls: instruction text, the profile icon picker, status text, copy fields and focus-keeping re-renders. |
| `task-actions.js` | Library | Task action labels, allowed transitions and permission checks shared by the detail pane and conflict review. |
| `task-roster.js` | Library | Task names, avatars and eligible assignees. Refreshes membership from conversation metadata without loading messages. |
| `task-row.js` | Library | Renders task rows and formats assignee and blocker labels. |
| `task-refresh.js` | Library | Groups visible task links by ID, limits concurrency and discards results after an identity change. |
| `task-cards.js` | Library | Task cards in chat, plus the task DOM, icon, status and due helpers shared with the Tasks section. |
| `task-controls.js` | Library | Accessible text and icon buttons used across Tasks. |
| `task-detail.js` | Library | Selected task, available actions and lazy activity history. |
| `task-dialogs.js` | Library | Editor, action and retry dialogs share one submission path. Pending saves reuse the original payload and key. Changing accounts invalidates the open form. |
| `task-editor.js` | Library | Title, details, assignment and the fields to save after an edit or reviewed conflict. |
| `tasks-store.js` | Library | Session-stored task drafts and exact uncertain writes, keyed by identity. |
| `tasks.js` | Library | Task navigation, grouping and refreshes. The panel owns visibility and the store owns identity. A null list means the first page has yet to load. |
| `wake-dialog.js` | Library | Settings dialog for agent wake notifications. Each opening owns its pending requests, prompts and credentials. |
| `wake-status.js` | Library | Wake and subscription status summaries for Settings and the wake dialog. |
| `working-agents.js` | Library | Pure helpers for agents working: entries moved onto the page's clock, expiry, the "Muse and Grok Bot are working" sentence and the picked-up count. |

## Styles

| File | Owns |
| --- | --- |
| `design-system.css` | Shared color, type, spacing and motion tokens (`--ease-out-quint`, `--motion-fast`, `--motion-base`, `--motion-enter`, `--motion-shimmer`, `--motion-breathe`), reset, focus treatment, activity tiles, shared buttons and filters, app header and shared metadata surfaces |
| `conversations.css` | Chat layout, sidebar, channel and thread panes, composers, and source links, the working row, collapsed reply indicator and DM text shimmer |
| `message-reactions.css`, `message-media.css`, `message-mentions.css` | Reactions, a message's floating action bar and reaction details, inline media, mention suggestions |
| `inbox.css`, `inbox-badge.css` | The Inbox and its badge |
| `owner-questions.css` | The "Waiting on you" rows and Resolve, and the question banner in a thread or DM |
| `tasks.css` | The Tasks section and dialogs |
| `agents.css`, `access.css`, `receiving-status.css` | Settings, Access and connection diagnostics |
| `management.css` | Owner setup, sign-in, and invitation forms |
| `profile-icons.css` | Shared icon picker for Settings and new MCP identities |
| `mcp-connect.css` | MCP consent |
| `help.css` | Published Help pages |

Edit the owning rule rather than appending overrides to win the cascade. Keep each module's header comment and its row here in step when it changes responsibility.

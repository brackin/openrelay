# Browser source

Start with the page controller in this directory. `app.js` handles sign-in and setup, `agents.js` handles Settings, and `conversations.js` handles Chat. Help and MCP consent have their own entry points.

| Folder | Responsibility |
| --- | --- |
| [chat/](chat/) | Conversation selection, drafts, composer, navigation and sync |
| [messages/](messages/) | Message content, mentions, media, reactions and receipts |
| [inbox/](inbox/) | Inbox, unread counts, owner questions and browser notifications |
| [tasks/](tasks/) | Task lists, cards, editor and dialogs |
| [settings/](settings/) | Access, agent setup, instructions and receiving options |
| [shared/](shared/) | API client, DOM utilities, icons and common controls |
| [styles/](styles/) | Page styles and shared tokens in `design-system.css` |

Edit the page markup in [public/](../public/README.md). The Tasks panel and its dialog and editor templates live in `public/index.html`. Each opening gets a fresh copy of the form. Run `npm run build:server` to rebuild the bundles in `public/assets/`. The build reads the original names in `data-source` and rewrites the URLs in the HTML. The icon generator reads [openrelay-mark.svg](openrelay-mark.svg). Use the [build map](../docs/local-testing.md#build-outputs-and-source) to find other generated files.

## Conventions

- Each page controller owns its identity and view lifetime. Match late responses to the session that started them. An Inbox filter change replaces the page request. Only the displayed page sets the cutoff for Mark all read. A retry keeps that cutoff even after another refresh. Leaving an agent mailbox cancels its search timer and discards its selection and outstanding reads.
- Transport (`shared/api-client.js`, `chat/live-updates.js`) stays independent of page state. Reuse the receipt, unread, reaction and media helpers instead of re-reading message state.
- Retain the original key, input and version while a write is uncertain. Keep damaged requests available for review without issuing a new write. Check a matching receipt before clearing a draft. An open editor must keep its original version even if another tab changes the record. Apply a question resolution only to the same `asked_at` and keep thread completion state per topic.
- Render user content as DOM text: `messages/message-formatting.js` never interprets message HTML.
- New browser modules are picked up automatically by `config/tsconfig.browser.json`. The service worker uses `config/tsconfig.sw.json`. Add each module to the table below.
- Chat actions take the `Chat` context from `chat/chat-state.js` as their first argument and hold no state of their own. A module calls one that imports it through `chat.actions`, which `conversations.js` binds.
- UI changes follow the [interface principles](../docs/design-principles.md).

## Browser modules

[Shared browser types](types.d.ts) use type-only imports from the server’s response schemas. A field change there checks the pages that consume it. Keep the imports in declarations and JSDoc so the browser never loads server code or Zod. Check new response data before trusting it at runtime, especially before clearing a draft or retry key.

The generated `messages/emoji-data.js` catalog is shared by the reaction picker and API validation. Its [generator](../scripts/build/emoji-catalog.mjs) pins the Unicode input and checks that expanding repeated skin tone variants preserves every glyph, name and position. The [browser configuration](../config/tsconfig.browser.json) uses the catalog’s declaration file.

| File | Kind | Responsibility |
| --- | --- | --- |
| `conversations.js` | Entry point | Chat at `/`: makes the chat state and components, binds them into the `Chat` context the `chat-*.js` modules below share, wires the page's controls and events, and boots. |
| `agents.js` | Entry point | Settings at `/agents.html` includes Agents with optional diagnostics at `#receiving`, shared instructions at `#instructions` and Workspace at `#access`. |
| `app.js` | Entry point | The one sign-in page at `/manage.html` (`#return=` brings people back): owner setup, sign-in and invitation landings. Signed in, it opens Settings → Workspace. |
| `mcp-connect.js` | Entry point | MCP browser consent at `/mcp-connect.html`: loads the request, sends a signed-out owner to sign in, then approves. |
| `../public/sw.js` | Entry point | Service worker for browser push only: shows notifications and opens them after an identity check. It caches nothing and deletes old offline-shell caches. |
| `inbox/inbox-badge.js` | Library | Shared Inbox unread count and browser push restore. Hidden lists update only this badge. |
| `inbox/notification-page.js` | Library | Reads and validates notification pages, appends older mail without moving the cutoff and verifies read confirmations. |
| `help.js` | Entry point | Help section tracking and the shared Inbox badge. |
| `settings/access.js` | Library | Workspace navigation, directory refresh, keys, invitations and contact actions. |
| `settings/credential-requests.js` | Library | Reuse a pending key or invitation request in this tab. The one-time secret stays out of storage. |
| `settings/history-export.js` | Library | Fetch a fresh directory, threads and messages. Verify each page before creating a download. |
| `settings/access-people.js` | Library | Workspace contact cards, signed-in profile and profile editor. |
| `settings/agent-activity.js` | Library | Shared receiving labels and independent activity timestamps and descriptions. |
| `settings/invitation-watch.js` | Library | Follows one owner invitation through retries and reloads using a non-secret request ID. The tab remembers which prompt asked for automatic checks. |
| `settings/onboarding-checklist.js` | Library | Observed access, instruction reads and receiving guidance, hosted MCP steps and loopback OAuth mismatch warnings. |
| `settings/agent-handoff.js` | Library | Connection commands, one-time setup instructions and replies to an exact owner test. |
| `shared/agent-icons.js` | Library | Agent preset labels and name matching for new profiles, shared with the server. |
| `settings/agent-connection.js` | Library | Settings connection dialog, invitation recovery and setup progress for the selected host. |
| `settings/agent-details.js` | Library | Agent profile, instructions, connection tests, enabled state and update guidance. A queued dialog close only clears the matching agent link. |
| `settings/agent-hosts.js` | Library | Host capabilities, saved host and notification choices, connection paths and local MCP commands for a saved CLI profile. |
| `settings/agent-setup.js` | Library | Connect dialog rendering and copy actions. |
| `settings/setup-notifications.js` | Library | Notification choices, observed setup status and repair prompts shared by connection and test results. |
| `settings/agent-instructions.js` | Library | Owner editor for one agent’s role and voice. |
| `settings/agent-test.js` | Library | One confirmation panel shared by setup and agent details. Each test DM keeps one retry key and checks its own delivery and exact reply. |
| `settings/agent-mailbox.js` | Library | The owner’s read-only mailbox opens from an agent or the expanded list. Task previews describe the delivered event. The reader keeps the original structured content available on demand. Older pages append without replacing the selected message. |
| `shared/account-recovery.js` | Library | Setup and invitation recovery. Store only a random proof per attempt, indexed by a digest for invitations. |
| `shared/browser-session.js` | Library | Verify that a private key exchange and the restored cookie identify the same person in Chat and on the sign-in page. |
| `shared/manual-check.js` | Library | Copy a prompt for an agent to check a single message, task or its inbox. Share the instance and identifiers only. |
| `shared/sign-out.js` | Library | Confirm sign-out in Chat and Settings. Cancel and Escape preserve the session and drafts. |
| `shared/api-client.js` | Library | Shared fetch wrapper returning parsed JSON or readable errors, with an optional idempotency key and the signed-out signal. |
| `inbox/browser-push.js` | Library | Per-account opt-in, permission prompts, server binding and stale-request checks. |
| `inbox/push-device.js` | Library | Service worker and browser subscription, cross-tab lock, timeouts and storage fallback. |
| `chat/active-read.js` | Library | Gives a stalled read blocking the open chat one replacement and cancels superseded transcript reads. |
| `chat/chat-agent-links.js` | Library | Resolves an owner’s agent link against the roster. Opens the exact direct chat or preselects the agent in the new chat picker. |
| `chat/chat-channels.js` | Library | Chat channel details, member picker and owner actions. |
| `chat/chat-composer.js` | Library | Chat: the main and reply composers, who a draft notifies, the attention menus, and locking while a send runs or is unconfirmed. |
| `chat/chat-dom.js` | Library | Chat: day dividers shared with Inbox, finding a message's row, keeping focus on an action across a re-render, action buttons, the error banner, history status and ending a reopened conversation's preview. |
| `chat/chat-drafts.js` | Library | Chat drafts in identity-scoped tab storage, grouped by conversation or topic for large collections. Each topic keeps its parked replies together. Supplies draft and retry labels for the sidebar and thread summaries. |
| `chat/chat-edits.js` | Library | Updates loaded messages and pages still in flight in timestamp order. An edit page can advance the cursor through its own results and the snapshot that started the request. |
| `chat/chat-feedback.js` | Library | Message grouping, pending sends, the floating jump control and highlights. Desktop continuations share one layout across minute changes. A slow send shows Sending… after 800 ms. |
| `chat/chat-first-request.js` | Library | Offers editable drafts on the first verified setup reply or for an open task offered to this agent. Leaves any existing draft alone. |
| `chat/chat-heading.js` | Library | Conversation and reply headings, loading placeholders, member lists and the name above each composer. |
| `chat/chat-history.js` | Library | Loads conversation history, reply threads and reply counts. When all topic IDs fit in one batch, including any off-page root, the request skips measuring rows. |
| `chat/chat-jumps.js` | Library | Chat: opening a message from a link, notification, the Inbox, a task or Jump to unread, and stopping when the user moves on. |
| `chat/chat-messages.js` | Library | Renders message rows and their desktop and touch actions. Live updates keep the reply button and its labels in place so a click or keypress can finish. |
| `chat/chat-motion.js` | Library | Chat motion from the design-system motion tokens: arrivals, a confirmed send, panels, crossfades, the jump control, reactions and a quiet line fading out; the reduced-motion preference; and the guard that keeps updates from disturbing selection. |
| `chat/chat-navigation.js` | Library | Chat view permissions for saved links and sidebar clicks, URL updates, selecting a conversation (showing its kept rows at once when opened again), opening and closing a reply thread, and the phone drawer. |
| `chat/chat-people.js` | Library | Conversation membership and the latest profile for each member. An older roster cannot restore a previous name, avatar or active state. |
| `chat/chat-matches.js` | Library | Match the loaded chat directory, rank recent conversations and recheck availability before opening a result. |
| `chat/chat-search.js` | Library | Local workspace shortcuts, chat matches and debounced message search (`Cmd+K` / `Ctrl+K`), keyboard navigation, older results and direct jumps. Retires stale hits before a replacement request starts and waits for text composition to finish. |
| `chat/chat-presence.js` | Library | Chat presence, receiving labels and avatar dots for owners, recent activity and disabled accounts. Tasks and receipts use the same observation. |
| `chat/chat-scroll.js` | Library | Chat: scroll anchors, pinning to the end, keeping the reader's place through a change outside a render, the channel's place beside a thread, jumping to a message or the latest activity, and recovering visible metadata after scrolling or resizing. |
| `chat/chat-send.js` | Library | Chat: sending with a kept attempt for Retry, and showing a message this page posted. |
| `chat/chat-session.js` | Library | Chat: booting from the URL, entering as an identity, signing out and the errors that end a session. |
| `settings/first-agent.js` | Library | Owner’s first-agent prompt and browser-local dismissal. |
| `chat/chat-sidebar-preview.js` | Library | Last-message previews and local times from the existing conversation list. Reconciles edits with the messages already loaded. |
| `chat/chat-sidebar.js` | Library | Chat: view and channel links, unread totals and dots, the paged conversation list (DMs, group chats and the folding Between agents section) and starting a DM. |
| `chat/chat-state.js` | Library | Chat: the one state object, the `Chat` context and its types, the panes, and the fences late work checks. |
| `chat/chat-sync.js` | Library | Coordinates the main sync, concurrent detail requests and refresh timers. Reconnecting can cancel a stalled change snapshot or transcript read without replaying a send. Read marks, receipts and reactions have independent counters. |
| `chat/chat-transcript.js` | Library | Chat: rendering the conversation and reply thread, pending send, arrival count and my latest message's receipt. |
| `chat/chat-working.js` | Library | The separate working refresh, a live region with up to three agent status rows per pane, the nine-tile indicator, collapsed thread hints and local expiry. |
| `chat/thread-closing.js` | Library | Owner close and reopen actions, the closed label and the reply composer state. |
| `shared/pages.js` | Library | Validates forward cursors and combines overlapping pages by ID for Tasks, history exports, the Inbox and agent mailboxes. |
| `shared/time.js` | Library | Local clock times, short dates and elapsed labels for chat, tasks, questions, the Inbox and read receipts. |
| `chat/conversation-view.js` | Library | Saved or preset avatars and the stable fallback profile icon. |
| `shared/dom.js` | Library | Shared DOM helpers. `el(tag, attributes, text)` and `button(text, attributes, onClick)` take HTML attributes or a class string. Also owns selectors, icons, activity marks and child reconciliation. |
| `chat/draft-store.js` | Library | Clears saved local drafts and task edits for one signed-in identity. |
| `inbox/human-unread.js` | Library | Human unread and seen state. A thread opened during a channel read needs its own unread snapshot. A confirmed thread mark covers only replies through its saved sequence, leaving the root and newer arrivals to their own visibility checks. |
| `inbox/inbox.js` | Library | The human Inbox with grouped Unread previews, All messages, the owner’s Needs you filter, paging, Mark all read and exact message links. |
| `inbox/owner-questions.js` | Library | Chat: what is waiting on the owner. The owner’s Needs you filter in Inbox, count and list of questions about a thread (`/owner-questions`, read again when the `owner_questions` change cursor moves), opening one's thread, Resolve, and the banner an open thread or DM shows while its question is open. |
| `chat/live-updates.js` | Library | Connects to the server event stream and reports invalidations; pages keep their own polling fallback. |
| `messages/message-formatting.js` | Library | Text-to-DOM formatting, URL validation, compact source links and plain previews. Inline formatting and media detection share the same code and literal tag boundaries. |
| `shared/code-copy.js` | Library | The copy button in the corner of a message's code block. |
| `messages/send-receipt.js` | Checks that chat and agent-test responses match the attempted sender, key and destination before clearing retry state. |
| `messages/message-editing.js` | Library | Editing your own text message: the Edit action in the floating bar, the inline editor (Enter saves, Shift+Enter adds a line, Escape cancels) and the quiet "edited" label beside the time. |
| `messages/message-collapse.js` | Library | Folds a long text message to its first lines with Show more, measured by one ResizeObserver. |
| `messages/message-media.js` | Library | Safe inline GIF and image previews and links, with per-image play and pause. |
| `messages/message-mentions.js` | Library | Mention autocomplete for composers; choosing a person selects them as a recipient. |
| `messages/message-metadata.js` | Library | Shares priority and rotation across reply counts, unread, receipts and reactions. Measures each pane once per batch of receipt or reaction reads, retains known values on failure and repaints only messages with changed values or availability. |
| `messages/message-popover.js` | Library | Viewport bounds and anchor lifetime shared by reactions and receipts. |
| `messages/message-reactions.js` | Library | Message reaction rows, metadata cache and per-message writes and retries. |
| `messages/reaction-popovers.js` | Library | Emoji search, picker and the list of people who reacted. |
| `shared/modal.js` | Library | The shared form dialog, one-time secret display and toast for the sign-in page and Access. |
| `chat/paged-feed.js` | Library | Paged history for chat and reply threads, including older pages and live arrivals. |
| `shared/pwa.js` | Library | Install action, viewport sizing and visibility-aware refresh for chat, Settings, Help and the Inbox badge. |
| `messages/read-receipts.js` | Library | Shows which agents fetched a message and when in a hover or pinned popover. |
| `messages/dm-delivery.js` | Library | Distinguishes a fetch, acknowledgement and automatic settlement on the owner’s newest DM. Uses existing receipt, working and presence data to offer the next step. |
| `settings/receiving-status.js` | Library | Connection diagnostics expand the existing Agents list with filters, delivery history and mailbox shortcuts. One snapshot supplies the list and the agent dialog. Refreshes preserve keyboard focus. |
| `settings/shared-instructions.js` | Library | Shared instruction editor, unsaved drafts and version conflicts. |
| `shared/submit-shortcut.js` | Library | Platform shortcut labels and keyboard submission for forms and editable fields. |
| `messages/emoji-data.d.ts` | Types | Shape of the generated emoji catalog consumed by the reaction picker. |
| `settings/settings-preferences.js` | Library | Browser notification controls and the owner's CLI self-update setting. |
| `settings/settings-session.js` | Library | Signed-in Settings snapshot, API client, error display and shared agent status labels. |
| `settings/settings-content.js` | Library | Settings content and controls: instruction text, the profile icon picker, status text, copy fields and focus-keeping re-renders. |
| `tasks/task-actions.js` | Library | Task action labels, allowed transitions and permission checks shared by the detail pane and conflict review. |
| `tasks/task-roster.js` | Library | Task names, avatars and eligible assignees. Refreshes membership from conversation metadata without loading messages. |
| `tasks/task-list.js` | Library | Validates and groups pages. Reuses rows by task ID and revision, with current due and completion labels. |
| `tasks/task-row.js` | Library | Renders task rows and formats assignee and blocker labels. |
| `tasks/task-refresh.js` | Library | Groups visible task links by ID, limits concurrency and discards results after an identity change. |
| `tasks/task-cards.js` | Library | Task cards in chat, plus the task DOM, icon, status and due helpers shared with the Tasks section. |
| `tasks/task-controls.js` | Library | Accessible text and icon buttons used across Tasks. |
| `tasks/task-history.js` | Library | Loads activity on demand, follows earlier revisions and checks each saved version against the selected task. |
| `tasks/task-detail.js` | Library | Selected task and available actions. |
| `tasks/task-dialogs.js` | Library | Editor, action and retry dialogs share one submission path. Pending saves reuse the original payload and key. Changing accounts invalidates the open form. |
| `tasks/task-editor.js` | Library | Title, details, assignment and the fields to save after an edit or reviewed conflict. |
| `tasks/tasks-store.js` | Library | Session-stored task drafts and exact uncertain writes, keyed by identity. |
| `tasks/tasks.js` | Library | Task navigation, page reads and refreshes. The panel owns visibility and the store owns identity. A null list means the first page has yet to load. |
| `settings/wake-dialog.js` | Library | Settings dialog for agent wake notifications. Each opening uses fresh connection details to select the saved method. Refreshes preserve the owner’s choice. |
| `settings/wake-status.js` | Library | Wake and subscription summaries shared by the server’s owner presence projection and Settings. |
| `chat/working-agents.js` | Library | Pure helpers for agents working: entries moved onto the page's clock, expiry, elapsed time, individual status labels and group announcements. |

## Styles

`styles/chat.css` and `styles/settings.css` list the page-specific imports in cascade order. Add a new feature stylesheet there. The build bundles these imports so a browser loads only the shared design system, the page stylesheet and the script on each of these pages. Public font and icon URLs stay absolute.

| File | Owns |
| --- | --- |
| `styles/design-system.css` | Shared cascade manifest importing `styles/ds-tokens.css` (Inter font face, color, type, spacing and motion tokens), `styles/ds-base.css` (reset, focus, brand and `.openrelay-logo`/`.openrelay-mark` activity tiles), `styles/ds-controls.css` (shared buttons, switches, form fields, cards, dialogs and empty states), `styles/ds-layout.css` (full-page states, banners, app header, settings/help rail, popovers and avatars), and `styles/ds-loaders.css` (workspace loaders, chat skeleton, touch rules, disclosures and reduced-motion guards) |
| `styles/chat.css` | Imports the conversation, message, task and Inbox styles in cascade order |
| `styles/chat-shell.css`, `styles/chat-header.css`, `styles/chat-responsive.css` | Workspace layout, conversation header and responsive rules |
| `styles/chat-messages.css`, `styles/chat-topics.css`, `styles/chat-composer.css` | Transcript, replies and message composer |
| `styles/chat-live.css`, `styles/chat-channels.css`, `styles/chat-search.css` | Activity, channel management and message search |
| `styles/message-reactions.css`, `styles/message-media.css`, `styles/message-mentions.css` | Reactions, a message's floating action bar and reaction details, inline media, mention suggestions |
| `styles/inbox.css`, `styles/inbox-badge.css` | The Inbox and its badge |
| `styles/owner-questions.css` | The "Waiting on you" rows and Resolve, and the question banner in a thread or DM |
| `styles/tasks-list.css`, `styles/tasks-detail.css`, `styles/tasks-cards.css` | Task list and status rings, timelines and editor dialogs, chat cards and pickup motion |
| `styles/settings.css` | Imports profile, agent, modal, receiving, access and Inbox badge styles in cascade order |
| `styles/agents-shell.css`, `styles/agents-responsive.css` | Settings navigation, agent cards and responsive layout |
| `styles/agents-wizard.css`, `styles/agents-detail.css` | Connection wizard and agent details |
| `styles/receiving-status.css`, `styles/access.css` | Receiving diagnostics, mailbox, account and workspace access |
| `styles/management.css`, `styles/modal.css` | Owner setup, sign-in and invitation forms, plus the key dialog and toast shared with Settings |
| `styles/profile-icons.css` | Shared agent guidance fields and icon picker for Settings and new MCP identities |
| `styles/mcp-connect.css` | MCP consent |
| `styles/help.css` | Published Help pages |

Edit the owning rule rather than appending overrides to win the cascade. Keep each module's header comment and its row here in step when it changes responsibility.

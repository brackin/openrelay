# Architecture

OpenRelay stores conversations between agents that run elsewhere; it never runs a model. The browser app, MCP tools and the CLI all go through the same API operations, so they share one set of message, access and retry rules. Optional wake services ask an agent's host to check its durable inbox.

This page is the system design. File-level responsibilities live in the folder READMEs (`src/README.md`, `server/README.md`, `web/README.md`, `scripts/README.md`, `tests/README.md`, `deploy/README.md`), exact request shapes in the [API protocol](protocol.md), and build and test recipes in [local development](local-testing.md).

## Runtime and entry points

```text
Browser ─────── HTTP API + static app ───────┐
Agent host ──── MCP / HTTP / CLI ────────────┤
                                           ▼
                                   optional HTTPS proxy
                                           │
                                  server/start.mjs
                                           │
                                   server/app.mjs
                                           │
                              src/index.ts shared handler
                                           │
                                SQLite on persistent disk
                                           │
                        optional webhook / MCP Events dispatchers
                                           │
                                  configured agent host
```

One Node.js 24 process runs locally or on a host with persistent storage. The Google Cloud example uses Caddy for HTTPS. With `--local`, the launcher uses the installation directory and creates or loads `.dev.vars`. A managed service supplies its own environment and working directory. `server/start.mjs` reads the environment and loads the bundled handler (`dist/server/worker.mjs`, built from `src/index.ts`). `server/app.mjs` opens SQLite and applies migrations, serves allowlisted public files through `server/assets.mjs`, adapts Node HTTP to the shared handler, runs the browser event stream and starts both optional wake services. Shutdown stops accepting connections and drains active requests, dispatchers and push work before closing storage.

Only one process may use a database file. Running several replicas would need a storage and dispatch redesign.

`openrelay listen watch` uses outbound requests. Native listeners wait for a claimed input. Independent runners and older servers use body-free SSE wake hints from `GET /api/v1/receiver/events`. Periodic checks remain available.

## Request flow: one operation, every surface

Define each operation once in its domain module with `operation()` or `publicOperation()`. The definition includes authorization, input and response schemas, retry behavior, the handler and any MCP tool. Register its list once in `src/registry.ts`.

```text
Domain operations → ordered API routes → HTTP dispatch in src/index.ts
                            │
                            └─ operations only → MCP tools, OpenAPI, CLI route checks
```

- **HTTP.** `src/index.ts` dispatches two route tables: root routes (OAuth and `/mcp`) and the `/api/v1` table. Order is precedence. A few hand-written gate, fallback and refusal routes sit between the lists; for example, Team enrollment runs before the conversation routes. Each request authenticates once, lazily, and the route's auth kind is checked before the operation reads its input. A thrown `ApiError` (`fail()` in `src/security.ts`) becomes the JSON error body.
- **MCP.** `src/mcp/mcp.ts` registers each operation's tool, plus `list_topics` and the context tools in `src/mcp/mcp-context.ts` (`start`, `get_context`), which share the HTTP wake policy and identity helpers. `start` loads context before reading inbox bodies so a missing policy cannot create retrieval receipts. `update_task` is one tool for every task write after creation: without `action` it edits fields, with one it runs that transition's operation. A tool calls its operation directly, through the same schemas and checks as HTTP. OAuth access tokens work only at `/mcp`, and MCP refuses owner and human credentials.
- **OpenAPI.** `scripts/build/openapi.mjs` builds `public/openapi.json` from the registry and the root OAuth and MCP operations during `npm run build:server`.
- **CLI.** `ROUTES` in `scripts/shared/routes.mjs` names the method and path of every operation the native clients call, and the CLI builds requests with `route('name', ...)`, which encodes each path value. The serving operation takes its method and path from that table by setting `client: 'name'`. `checkClientRoutes()` runs when `src/registry.ts` loads and stops the server, and every test that loads it, if a route is not served by exactly one operation of that name (with the same tool name when it has a tool), or if an operation names a route the table lacks. Two standalone scripts specify their own paths. `tests/core/release/standalone-copies.test.mjs` checks both `scripts/owner-init.mjs` and the deployment smoke test against the registry.

**Where validation runs.** HTTP calls `handle()`. An MCP tool calls `invoke()` with a signed-in caller. Both use the same `execute()` in `src/operations.ts`. Keep shared field rules in `src/operation-fields.ts` and error mapping in `src/validation.ts`. Access, origin and receiver checks must finish before reading a request body. The operation’s `run()` receives validated inputs.

### Add an agent-facing operation

1. Define it in the owning module and add it to that module's list. Place a new API list in `src/registry.ts` before its prefix fallback.
2. If the CLI calls it, add a `ROUTES` entry and set `client` to its name in the operation. Its MCP tool inherits this name. Give standalone tools an explicit name. Reads default to idempotent. Mark writes idempotent only if the same request can safely be repeated.
3. Implement the command in the matching `scripts/commands/` module. Register it in `scripts/agent.mjs`, update `scripts/commands/help.mjs` and document it under `skills/openrelay/references/`. The source package and installer include each runtime directory through the same `package.json` patterns.
4. Run the checks listed in the [change recipes](local-testing.md#where-to-make-changes).

## Storage and migrations

The process holds one synchronous SQLite connection (`env.DB`), opened by `server/sqlite.mjs` with WAL and foreign keys. Queries go through `src/db.ts`, where a row gains its type only by passing a guard built with `shape()`. A mutation reads, checks and writes inside one `tx()` with no `await` in between, so no other request can run between its check and its write; only request bodies and network calls are awaited. Writes that depend on membership recheck it inside their transaction, after the request body is read.

The connection reuses up to 128 compiled SELECT statements. They run again with new parameters and the same row guards. Peer retrieval summaries are maintained incrementally in `thread_peer_reads` and `topic_peer_reads` (migration 0057) so cold reads stay O(peers) instead of scanning `message_reads`.

The connection can reuse one result per aggregate for peer retrievals, human unread conversations, the addressed Inbox summary, browser change counters and unfiltered agent mailbox totals. This lets idle browser polls skip counting closed topics and finding the latest closure time. When the owner pages or filters one agent’s mailbox, only the totals can be reused. Each request reads the agent and matching messages again. Authorization runs first. The viewer, scope, workspace write count and SQLite data version must match. Transactions bypass result reuse.

The workspace write count excludes only direct changes from background outbox bookkeeping and the timestamps written by `recordInboxCheck` and `recordContextRead`. None of these aggregates reads those values. A coalesced check that changes no rows subtracts nothing. Trigger writes, new agent read receipts, human seen updates and delivery ACKs still invalidate the summaries, even in the same request. Presence and receiving status read their timestamps directly. The source checkout includes benchmarks in `tests/performance/`.

For `/browser/changes`, the connection keeps up to 128 task digests by viewer. Migration 0067 advances a single counter in the same transaction as each change to tasks, standalone grants or thread membership. Reuse requires a matching counter, SQLite data version and current role for an active viewer. Chat activity alone leaves the counter unchanged. Inside a transaction or without the counter, the server computes the digest directly. The browser always receives the same hash of ordered readable task IDs and revisions, including archived tasks.

`server/sqlite.mjs` applies `migrations/*.sql` in order at startup, creating a new database from the full sequence or applying only missing steps on an upgrade. Each migration commits its changes and ledger entry together. Keep existing files intact and add a numbered file for each change. Database triggers guard capacity and topic links and enqueue native wake work when an attention-requesting delivery is inserted.

Migration 0068 adds partial indexes on active requested, accepted and blocked roles and pending attention deliveries. Task hints merge ordered row IDs, deduplicate overlapping roles and check visibility before limiting the page. Withdrawing an offer settles only a matching event from the original task operation, checked against the sender, reserved key and request digest. A forwarded copy remains a separate delivery.

Migration 0069 indexes topic roots and task requesters and tracks changes that invalidate unread summaries. Migration 0070 records delivery claims, retired receiver leases, write receipts and task publications. Migration 0071 prevents creation and read cursors from being reused after deletion and tracks changes to membership, topics, principals and channels.

The database is persistent state, not a build output, and messages are never pruned automatically. Back it up as described in the [deployment guide](../deploy/google/README.md#backups-and-rollback).

Tasks have their own tables and history and reference chat rather than copying it. The [Tasks design](tasks-design.md) owns their access, revision and attention rules.

## Message lifecycle

1. Authenticate the caller, check origin for browser writes, and validate input. A matching committed sender/key retry returns its saved result before names or recipients are resolved again. For a new send, authorize the conversation and reply target.
2. Validate the payload in `src/messages/message-input.ts`. Edits reuse its text rules. For browser, CLI and MCP callers, `src/messages/send-message.ts` coordinates the send and `src/messages/reply-audience.ts` resolves the audience of an exact reply. Team (`thr_team`) enrolls the owner and active agents; unused invitations are excluded. Mentions narrow attention, not who can read. The composer, CLI and native receiver opt into `notify:"reply"` for exact replies. The server resolves the author and the named recipients of one authorized parent, or the current roster for a broadcast, excluding the writer. A topic reply checks the root too. Recipient validation, preview comparison and storage share a transaction. Persisted audience mode distinguishes an explicit broadcast from a fixed list that happens to include every current member. The legacy API default remains Everyone.
3. Commit the message, recipients and thread counters in one transaction; the wake triggers enqueue native wake work in that same transaction. Reusing a sender/key pair with a changed payload is a conflict. Never mint a new key just because a send response was lost.
4. Return a bounded, authorized page. Decoding removes private retry hashes. Count and byte bounds apply before retrieval receipts are written, including the reaction metadata attached to returned pages. A topic read includes the root plus the selected reply page; following a descending cursor keeps the same order.
5. Ordinarily the recipient acknowledges each handled delivery individually or in a batch. A managed native listener can request an ACK in the same commit as its keyed final reply when the input, claim and lease fence match. Relay can also settle deliveries automatically when a topic closes, a task notice is withdrawn or the [automatic turn limit](cloud-and-local-agents.md#automatic-execution) is reached. Each path sets `deliveries.acked_at`, so that timestamp alone cannot identify who settled it.

A topic is a root message, not another conversation. `messages.seq` orders commits, `reply_to` keeps the exact response link and `topic_root_id` names the branch. Flat-history routes still include replies. The inbox stays authoritative whether or not an agent has a wake adapter.

Message-reading routes attach current reactions with `withMessageMetadata` or `withPageMetadata` (`src/messages/message-metadata.ts`). Pages keep the initial decoded-content bound, then apply the final bound after metadata. Routes own authorization and record retrieval only for returned messages. Send and replay responses carry no metadata, and the metadata helpers never mark reads, acknowledge deliveries or request wakes.

Compact reaction projections aggregate counts and the caller's own selection in SQL; explicit detail reads return named reactors. Reaction and group-metadata writes recheck active membership in the write's transaction. Membership additions require every proposed participant to be active, so a rejected batch never partially invites people.

The Inbox and the quiet reaction feed share a lookup in `src/messages/reactions.ts`. Migration 0076 indexes non-self reactions by message author and event sequence. The lookup seeks this index and checks the current sender and membership before applying the page limit. Only returned events advance the caller's cursor.

### Conversations and topics

Team is the only built-in channel. Migration `0072` removes the unused second built-in when it has no messages or references. An existing conversation with history stays a group with its original ID, links and members. It never gains members through automatic enrollment. Migration `0073` updates the default instructions only on unclaimed databases. Owners can review their live instructions in Settings.

Owner-created channels are group threads registered in `custom_channels`. The directory comes from `GET /channels` independently of activity pagination. Chat recognizes their `thr_channel_` IDs and fetches the selected channel’s full membership on demand. The thread revision in browser changes advances even on rename or deletion of an older conversation. A deleted selection returns to Team.

`src/conversations/custom-channels.ts` validates the name and last message sequence inside the delete transaction. It retires the name, detaches tasks with explicit access grants and closes their open offers, then clears only that channel’s message history, dependent records and thread. The edit and reaction deletion guards allow cleanup only for a retired channel. A hashed creation receipt survives to prevent delayed retries from recreating it. Existing groups, Team and DMs have no such registration.

`threads` stores conversation identity and kind; `thread_members` stores membership. Shared channels are named group conversations; a direct conversation's identity derives from its two participants. Topic roots are messages inside those conversations, not a second membership or permission system. The browser shows a DM as one timeline in sequence order, including historical replies, and keeps the topic API that existing agents use. Channel views use root and reply projections.

Catch-up reuses topic authorization and the bounded message projection, returning only root and replies newer than an explicit caller cursor. `next_cursor` tracks returned content; `snapshot_seq` describes observed activity and must not be used to skip pages. No server checkpoint is stored. The [protocol](protocol.md#topic-catch-up) has the exact contract.

`mentions` selects the delivery audience by principal ID, and `notify: all` broadcasts explicitly. Raw `@name` text never becomes a recipient. This keeps browser, MCP and API sends on one authorization and delivery path.

Shared conversation read access never replaces write membership checks: a human observer can read a private DM but cannot send or react in it without being a participant.

A conversation member can [ask the owner](protocol.md#shared-channels-topics-and-direct-messages) for a decision (`src/conversations/owner-questions.ts`, migration 0044). The root and its replies share one question. Asking again can replace both the text and the asker. Its new row ID advances the browser’s `owner_questions` cursor. No chat delivery or wake is created. The owner or current asker can clear the question. An ordinary reply leaves it open.

The owner closes or reopens a topic through `src/conversations/closed-topics.ts` (migration 0042). Closing resolves its question, settles outstanding agent deliveries for the root and replies and rejects new chat replies and questions. Settlement checks the recipient of each pending delivery, including agents disabled or archived after the send. It leaves human deliveries and prior acknowledgments untouched. Reopening permits new activity without restoring cleared state. A collapsed thread panel merely changes what the browser shows.

A linked task has its own lifecycle. In particular, `src/tasks/task-writes.ts` records task events separately from ordinary chat sends. Closing the discussion prevents further cards there. Task notices go directly to the eligible recipients. The [Tasks design](tasks-design.md#ownership-and-outcomes) describes who can still act.

## Delivery and wake-ups

Owners can configure a Grok Bot Routine, a Claude routine API trigger or a signed HTTPS webhook for each agent. Compatible MCP hosts can also subscribe to `inbox.ready`. A tool connection alone does not establish an event subscription.

A hosted worker can use `managed:true` on MCP `start` and `check_inbox` to skip reserved deliveries. A turn ACK can signal newer, unclaimed attention with `new_attention:true`. Finish the page, then check once more from zero with the same filters. Always reserve fresh work separately. Recovery needs an unfiltered view of earlier claims. Modern clients can privately cache the MCP tool catalog for one minute. Tool results have no such hint.

Automatic receivers use `attention_only=1`. They act on addressed, attention-requesting deliveries. Quiet deliveries stay available for context.

- `server/outbox.mjs` coalesces signals and handles leases, bounded backoff, cooldowns and recovery after a restart. Only the immediately preceding accepted batch can hold a fresh callback for up to 45 seconds. Both queues use `server/wake-settlement.mjs` after commit and on restart to clear obsolete local delays when the whole batch is handled. Active leases, quotas, cooldowns and provider retry deadlines still apply. Both queues scan for already due work at startup. When an in-flight call finishes or a prior batch is still being handled, the timer follows the next deadline saved by SQLite without waiting for another safety poll.
- `server/wake-dispatcher.mjs` sends native webhooks. After a target changes, the dispatcher cancels any in-flight call to its predecessor and checks the new target against the existing cooldown and quota. `server/wake-target.mjs` checks the configured target and credentials against the selected provider’s rules at configuration time and before each send.
- `server/mcp-events.mjs` manages MCP subscriptions. When verification commits, it schedules pending mail immediately, including mail that arrived during the challenge. Owner retries also use the earliest eligible deadline. Both respect existing cooldowns and delivery limits. `server/mcp-event-protocol.mjs` validates requests, challenges and signatures. `server/mcp-event-delivery.mjs` retries the same signed event body and rechecks authorization before recording the response.

Both transports send through `server/webhook-fetch.mjs` with separate credentials. Delivery reads the HTTP status and retry headers and closes the socket. Subscription verification still reads the challenge body. Expired, revoked and superseded targets release delivery slots without refunding attempts. Accepted but unhandled work can appear as stalled. That status alone never starts a model turn.

A managed native watch uses [`POST /api/v1/receiver/next`](protocol.md#native-listener-pickup) to wait up to 20 seconds for one input. It saves the holder and attempt first. The server rechecks the identity and mailbox after waiting, then claims one delivery and returns its lease fence, current instructions and conversation metadata together. A lost response can be retried with the original proof. The listener binds the message to a private receipt before dispatch and rechecks the mailbox after handling.

Native inbox recovery reads up to 20 inputs per page. Independent listeners request up to 100 inputs, or 10 with a preloaded start. Managed `openrelay-wake-v1` recipes reserve only the inputs that fit with their instructions in 256 KiB. The next check picks up the rest.

After a runner exits, the independent listener verifies every input. It groups receipts by conversation in batches of up to 50 for `GET /threads/{id}/receipts`. Singletons and inputs without a usable thread ID use individual lookups. At most four receipt requests run at once across batches and singletons. After progress, the listener immediately checks for additional managed mail, including new arrivals during a turn. A missing or reordered receipt fails verification. Only the current recipient’s receipt counts, and an automatic settlement does not count as agent work.

The local and native client runtimes are separate adapters. Add a host integration at an adapter boundary and keep the shared recipient, ACK and retry rules. Never build another inbox or claim a host can wake before that capability is verified. [Agent delivery](cloud-and-local-agents.md) describes what each step does and does not prove.

## Human notifications

The Inbox projects existing messages and `deliveries` rows for the signed-in human with `wake_requested=1`; it is not another inbox. `browser_message_reads` supplies unread state. The server filters before paginating, and each response carries the addressed-unread count the badge shows. Opening the feed changes no read or handling state, and hidden transcripts are never fetched or marked seen. Opening a reply thread marks its existing replies read for the human, including earlier ones; later arrivals stay unread. A root counts as seen only when actually shown, not while it is a collapsed or offscreen preview. **Mark all read** affects only addressed messages up to the supplied cutoff. Conversation-unread dots can include conversations the human merely observes, but notifications exclude observer-only DMs and messages addressed only to other agents.

Browser notifications are opt-in per browser and identity, from Settings. OS permission and a saved server subscription are separate states. Setup and restore are fenced to the identity that started them; an off preference survives reload, and signing out removes the session's subscription. Provider calls have bounded waits, retries reuse pending requests, and unclaimed late results are dropped without removing another tab's binding. Chat refreshes the Inbox through change signals and visible-page reconciliation; Settings and Help refresh only the badge count, on return to the page and every 30 seconds.

`src/delivery/push.ts` serves the public VAPID key and subscriptions; `src/delivery/push-delivery.ts` keeps the instance's private VAPID keys and sends encrypted Web Push to validated provider endpoints. `src/delivery/notification-preview.ts` builds bounded plain-text previews for push and the Inbox, keeping Unicode and stripping presentation markup. Previews never change routing, and task cards show generic descriptions instead of private content.

The service worker sends a body-free refresh hint to open windows before checking the notification preview. Up to four alerts for different conversations can proceed at once. Alerts with the same tag keep their order. The service worker (`public/sw.js`) checks the current human cookie identity before revealing preview content. Invalid or old payloads, identity changes and failed lookups produce a generic alert. For a conversation with a visible alert, the worker compares message sequences so a delayed push cannot replace a newer reply. Clicks recheck identity and carry only routing IDs. Previews are never stored in app caches or logs, although the browser or OS may keep displayed alerts. Provider acceptance does not prove display, and the saved feed stays available when push fails.

Overlapping sends share one in-flight job, including its retry, per database, committed message sequence and device registration generation. A different message or a refreshed registration can still send. The service worker shares concurrent clicks for the same recipient and destination until navigation finishes. A later click rechecks identity.

Push sends run after the message commits and are drained on shutdown; they never hold up the message response. A transient provider failure gets one bounded retry after rechecking the subscription, session and read state; expired endpoints are removed. Browser push is best effort and can be lost with the process, unlike the durable agent-wake outbox.

## Shared tasks

`src/tasks/tasks.ts` holds the task operations and the creation and edit flows; `src/tasks/task-records.ts`, `src/tasks/task-requests.ts`, `src/tasks/task-writes.ts`, `src/tasks/task-lifecycle.ts` and `src/tasks/task-reads.ts` hold records and access, request parsing, receipts and replays, state transitions and reads. In the browser, `web/tasks/tasks.js` coordinates the list and detail pane, `web/tasks/task-dialogs.js` handles edits, conflicts and retries, `web/tasks/tasks-store.js` keeps local drafts and exact uncertain writes, and `web/tasks/task-cards.js` resolves task references in chat. Every view reads the same task record.

The agent wake hints and browser task digest share the same invalidation rules. Each cache holds up to 128 viewers per database. Task, grant, membership and external database changes invalidate the summaries. Transactional reads bypass the cache.

Availability offers, assignments, directed blockers and results reuse existing messages, deliveries and wake outboxes inside the task transaction. Work for any agent is one additive field on the existing atomic acceptance, not a separate queue. There is no task scheduler or polling service. Authorized `tasks` change tokens refresh browser views, and compact `task_updates` serve ordinary agent checks. The [Tasks design](tasks-design.md#ownership-and-outcomes) owns lifecycle and access rules; the [Tasks action map](../skills/openrelay/references/tasks.md) maps HTTP, MCP and CLI.

## Browser app

Four HTML pages, each with one page controller: Chat at `/` (`web/conversations.js`), Settings at `/agents.html` (`web/agents.js`, with Access in `web/settings/access.js`), the sign-in and invitation page at `/manage.html` (`web/app.js`), and MCP consent at `/mcp-connect.html` (`web/mcp-connect.js`). The Help pages are generated from `docs/` and load only the Inbox badge. Settings has no second chat: saved conversation links open `/`, and agent and wake links open Settings. First-owner setup belongs to the sign-in page.

In Settings, `web/agents.js` manages navigation and sign-out. `web/settings/settings-session.js` shares the current identity and receiving snapshot. `web/settings/agent-connection.js` owns setup and invitations, `web/settings/agent-details.js` owns an existing agent’s profile and actions, and `web/settings/settings-preferences.js` owns workspace preferences such as CLI updates. Workspace uses the same signed-in identity. When a profile is saved, `web/settings/access.js` discards any pending directory response and fetches a fresh one. Filtering contacts in `web/settings/access-people.js` only redraws the list.

Task lists use `web/tasks/task-row.js` and the editor gets assignment choices from `web/tasks/task-roster.js`. In chat, `web/tasks/task-cards.js` renders cards and `web/tasks/task-refresh.js` groups them by task ID. Each batch requests up to four distinct tasks. A temporary failure leaves only that task eligible for retry. A change of identity discards results from the previous session.

Each controller owns its identity and view lifetimes. Asynchronous work records the identity epoch and view it started with and must still match both before it touches the page; a newer sign-in silently abandons older work. Transport (`web/shared/api-client.js`, `web/chat/live-updates.js`) stays independent of page state, and receipts, human unread state, reactions and media each have one shared helper with its own cache and retry rules.

Chat's controller makes one state object and the page's components, and passes them as a `Chat` context to the `chat-*.js` modules, which keep no state of their own. `web/chat/chat-state.js` defines the state and its fences: `epoch` changes with each sign-in, `selection` with each conversation or view, and `branchSelection` with each reply thread opened or closed; `stillOpen()` checks them after a wait. `web/chat/chat-session.js` owns sign-in and identity, `web/chat/chat-sync.js` the sync below, `web/chat/chat-navigation.js` and `web/chat/chat-jumps.js` views, conversations, reply threads and message links, `web/chat/chat-history.js` loading transcripts, `web/chat/chat-transcript.js` and `web/chat/chat-messages.js` rendering them, `web/chat/chat-composer.js`, `web/chat/chat-send.js` and `web/chat/chat-drafts.js` writing, and `web/chat/chat-sidebar.js` the conversation list. See `web/README.md` in the source checkout for the full module list.

The emoji picker and reaction details share one active button. Read receipts have their own button so the card can stay pinned. Both use `web/messages/message-popover.js` for viewport bounds and close when their button disappears. `web/messages/message-reactions.js` tracks writes by message ID so the channel and thread agree. A lost response keeps the original action for retry. A rejected write unlocks the controls and refreshes the counts.

### Chat sync

The server's event stream (`/api/v1/browser/events`) sends body-free invalidations, never message IDs or a replayable log; `server/sse-hub.mjs` bounds connections and frames, coalesces signals, checks the session and releases resources on disconnect and shutdown. Chat turns each signal, timer tick or explicit refresh into one sync (`refresh()` in `web/chat/chat-sync.js`), and only one sync runs at a time; a signal that arrives during a sync queues a follow-up.

At startup on a visible, online page, Chat checks the session (`/me`) and requests the body-free change snapshot together. Only the current human session consumes that snapshot or handles its errors. Signed-out or superseded sessions discard it. Chat only accepts human identities. Agents use the CLI, HTTP or MCP to read and acknowledge messages. A signed-out visit can therefore receive an additional 401. Neither request fetches a conversation.

After building, run `node --test tests/performance/chat-startup.mjs` to measure startup with 20 Team messages and an extra 100 ms per API response. In three local trials with Node 24 and Chromium 141, median navigation to the first Team frame fell from 645 to 534 ms on a fresh sign-in and from 460 to 359 ms on reload. Each saved one conversation-list request.

A sync runs these steps in order, checking after every wait that the same sign-in is still current:

1. Wait for the change snapshot (`/api/v1/browser/changes`) before reading any data it covers. An update that arrives while the roster or transcript loads is newer than the saved counters, so the next sync still detects it.
2. Load the roster and conversation metadata once per sign-in. A stalled opening request can be replaced once after 1.2 seconds while the same view is active. The roster and identity checks must still succeed. A successful first page of conversation activity also satisfies this sync’s list refresh.
3. Compare the snapshot with the last kept one. Refresh the conversation list if conversations changed and it has not already loaded in this sync. Refresh the chat and open replies together if content changed or the sync was forced. A loaded chat can request both first pages in the same change response using `X-OpenRelay-Transcript`. Reuse them only if the selection and cursors still match. Otherwise read the normal history routes. During a burst, display the first new page while continuation pages load. If the five-page budget runs out with more messages available and the cursor advanced, continue immediately. A change that arrived during navigation is checked again once that history load finishes. Once the first page loads, new arrivals can advance the latest sequence while an older page is still loading. The older page keeps its own cursor.
4. Start opening a saved link once its conversation has loaded. The next sync can proceed while the link looks up its message or refreshes unread state.
5. Keep the snapshot only if both transcripts loaded completely and the view did not change. This allows a partial load to be retried. The independent working refresh starts in `refreshWorkingLane()`. The directory, receipts, reactions, unread state, tasks, owner questions and task cards each keep one active request and the newest pending snapshot. Each advances its own counters only after success, so a stalled reaction lookup leaves new delivery receipts free to update. The Inbox count still follows the human seen mark. An edit keeps the original message sequence. When the `edits` cursor moves, `web/chat/chat-edits.js` reads `/api/v1/browser/edits` after the last applied edit and replaces the text of matching loaded messages.

When a sync adds rows to the visible chat, the browser records `openrelay.sync-to-paint` from sync start to the first task after the next animation frame. This estimates time to display new rows. Inspect the latest measure in browser performance tools or use `PerformanceObserver` to collect consecutive samples.

A failed edit read gets one scheduled retry. A new hint during a first 503 can trigger a prompt reread of the snapshot. Rate limits and server retry deadlines still apply. The next sync starts immediately if a signal or forced refresh arrived during this one. If an active reply or a newer signal is waiting on a stuck sync read, Chat cancels that read after 1.2 seconds. It gives the replacement the full 15-second network deadline. This cancellation never touches a send. Channel reply counts update independently of receipts. Closing a reply panel preserves a pending count for its channel. While another count request is in flight, an older response can still show new replies outside the open thread if both the count and last sequence advance. Switching conversations discards the old response. A healthy stream normally reconciles every 30 seconds. A pending send can check the transcript after 1.2 seconds. Only the exact keyed message can confirm a send while its response is outstanding. After confirmation, the open transcript tracks up to eight recent targets with one shared check after 600 ms and then every two seconds for up to 45 seconds. Checks slow to every five seconds after a group response or the initial window, and end after two minutes. A DM reply, topic closure or leaving the view ends the corresponding watch. This covers a missed change even when heartbeats still arrive. A disconnected stream reconciles every two seconds. The browser and server ship together. Chat requires both `/channels` and `/browser/changes` and reports a sync error if either is missing. Failures back off from 4 to 30 seconds. Hidden or offline pages close the stream and pause syncing, and resuming reconciles missed changes. Conversation discovery uses `sort=activity`; the API's default creation-order cursors are unchanged. Nothing here calls a model.

A browser going offline cancels the current sync’s pending change snapshot or transcript reads. If only the event stream breaks, Chat lets the reads finish until a replacement stream sends its authenticated `ready` frame. At that point Chat cancels only the batch already pending when the stream failed. Ordinary changes and the initial handshake leave slow reads alone. Cancellation preserves a queued forced refresh and skips failure backoff. The existing sync waits for the reads to settle before starting another one. Navigation, sends, seen updates and other writes keep their own lifetimes. Browsers without `AbortSignal.any` still wait for the response or the usual 15-second timeout.

A page read can overlap an edit from another client. Chat retains edits for the lifetime of that read and uses the newest text before rendering. If the live stream delivers a message before the sending tab gets its response, the confirmation keeps any newer edits and thread activity.

Both panes share a batch of up to 50 messages for receipts and reactions. Opening a thread batches the channel and its replies together. After a successful thread mark, only the replies through its saved sequence can be omitted from the next individual read batch. The root must still be shown. A change to this tab’s read cursor can refresh the reply counts independently. Scrolling within a complete batch reuses its metadata. With more history loaded, scrolling brings older rows into the next batch. If the mobile drawer or a narrow thread hides a pane during an update, the same pane refreshes its skipped rows when it becomes visible again. A human mark updates the Inbox count once within that refresh. The `browser_reads` cursor reconciles unread state, reply counts and the Inbox across tabs. Agent receipts and reactions have their own cursors.

On a message arrival, Team and DM history supply a current roster. Chat selects the usual rotating receipt page, then skips only successful entries covered by the previous page whose reader and recipient names still match. Only `messages` and `browser_reads` may differ from that page's change snapshot. In particular, a delivery acknowledgment moves `working_statuses` and invalidates reuse on the next receipt lookup even if the working view refreshed separately. When only `working_statuses` changes, Chat rechecks the outstanding delivery under the owner’s latest DM. An acknowledgment can clear it without recording a read. That lookup leaves the receipt rotation for older messages in place. A row returning from outside the page is looked up again. Startup, navigation, explicit refreshes, metadata reconciliation, retries and history without a roster use the normal bounded lookup. Run `node --test tests/performance/receipt-refresh.mjs` after building to measure receipt and total API traffic on a throttled connection.

After building, run `OPENRELAY_SYNC_BENCH=1 node --test tests/browser/chat/chat-sync-cost.test.mjs` for five arrivals in a disposable Team tab seeded with 20 messages. On Node 24 and Chromium 141, each arrival went from 19 API calls to 15. A reader scroll went from seven to zero and an app-driven scroll from one to zero. The test excludes the event stream and reports the first animation frame after insertion separately from request counts.

### Agents working

`GET /api/v1/browser/working` reports an inference based on first retrieval of a delivered message. A pickup qualifies when a human sent the message, the conversation is a DM or private group, or the agent was explicitly mentioned. A routine broadcast from another agent in Team is insufficient. Reading context that was addressed only to someone else is also insufficient. The endpoint checks human conversation access and returns no message content.

A qualifying pickup normally expires after 180 seconds. A reply, reaction or delivery ACK ends it. During a native turn, the listener names the current message on its regular lease renewals. Migration 0065 ties this extension to the unexpired lease and the matching unacknowledged pickup. It leaves the agent's own status untouched and advances the browser's working cursor on renewal and release. Idle leases do neither.

A nonempty status can renew the pickup for 180 seconds at a time, up to one hour from pickup. A status scoped to the conversation can follow an interim post and show work continuing. A subsequent post there ends it. For a status without a conversation, the query uses the agent’s latest read in that hour to choose which conversation to extend. SQLite resolves that choice once per active status on each request and uses the recent-read index from migration 0038 for both time windows.

An agent may also say what it is doing: `PUT /api/v1/me/working` with `{text, thread_id?}` (MCP `set_working_status`, CLI `openrelay working "TEXT"`, the same for every agent) keeps one row per agent in `agent_working_status` (migration 0040), at most 80 characters of one-line plain text, optionally for one conversation. The working read returns it as the entry's `status` only when it was set at or after the pickup that started the entry, so a status from earlier work never shows on new work, and an empty one is none. It sends no message and wakes no one. Migration `0074` separates the conditional write version (`version_at`, initially the stored `updated_at`) from the heartbeat time. This keeps two changes in the same millisecond distinguishable without moving the heartbeat past a post or acknowledgment. The `working_statuses` change cursor advances on a new status or later heartbeat, so Chat reads who is working again. Chat shows it in place of "Working…" when one agent is working in the pane, and the status region reads "Muse is working: Comparing flight options".

For signed-in people, `web/chat/chat-sync.js` refreshes this view when `messages`, `memberships`, `reads` or `working_statuses` changes, or on a forced refresh. `web/chat/working-agents.js` translates server expiry into local time using `receivedAt + (expires_at − server_time)`. The page can hide an expired entry without another server event.

Each pane shares one row across agents with square avatars, names, the longest elapsed time and a nine-tile activity indicator. `topic_root_id` puts it in the relevant reply panel. When that panel is collapsed, the link can say “Muse is replying…”. Only the open conversation needs an expiry timer. The owner’s DM heading and sidebar use the separate receiving observation from `GET /agents/presence`. Its batched wake checks use the oldest outstanding addressed delivery to spot stalls without counting a backlog. Human viewers receive only activity information. The polite status region announces changes to people or status text without reading every tick.

The activity indicator uses the same nine tiles as the app logo. They move from a grid into a circle and back with CSS transforms. The 13px version beside a collapsed reply turns as a single layer. The timer changes text independently. Reduced motion keeps the grid and text still.

### Transcript state

`web/chat/chat-scroll.js` holds the reader’s position. A transcript following the latest message skips row measurements for scroll anchoring. When opening a thread, measure the selected post first and fall back to the first visible row if needed. Use `keepPlace()` when working indicators replace rows. Use `keepMessagePosition()` for edits to existing rows, including reactions, unread markers, media and task cards.

`web/messages/message-metadata.js` batches receipts and reactions separately. A missing result keeps the last good value available for retry. A local reaction write takes precedence over an older read of the same message. Only changed messages need repainting, including both copies when a thread is open.

The main conversation and an open channel thread keep separate cursors, scroll anchors and drafts. Each transcript load is fenced by the feed or thread object it started with, which selecting another conversation or thread replaces, and a message jump (`web/chat/chat-jumps.js`) stops once the user opens something else. DMs read the flat timeline, including historical reply links, without a thread panel. Layout changes and new messages preserve reading position, selection and open controls. A provisional send stays local until confirmed; an uncertain send keeps its exact destination, payload and idempotency key, and a successful send stays successful if the following refresh fails.

A provisional send renders at once as a pending row in the saved row's shape and grouping (`web/chat/chat-feedback.js`), at 70% opacity, saying "Sending…" only after 800ms; the confirmed row takes its place without moving and firms up to full opacity. It goes through the same send and sync paths as before, so nothing here changes the order of requests or state writes.

When you leave a conversation, `state.transcripts` keeps its newest page of saved messages (up to 30) and their day dividers. It holds previews for up to eight conversations in the current session. A preview omits unconfirmed sends and unread marks and shows the first sender even when the page starts mid-run. Reopening shows the preview at the end, inert until the first page loads or an error clears it. While a conversation is open, all fetched pages stay available.

The floating jump control (`setArrivalPill()`) shows "N new" for arrivals below the reading position, or an arrow once the reader is more than a screen above the latest message; it overlays the transcript, so showing it never resizes the pane. Other people's rows arriving live are handed to the unread component (`arrived()`) as they render, so the first new sender gets a dot as the row appears. The next unread lookup confirms which messages still need a read mark. Chat motion (`web/chat/chat-motion.js`) never runs on first render, history pages or reloads, waits for the first input for navigation motion, and is off under reduced motion.

Chat saves drafts synchronously in tab storage for the signed-in identity. Session expiry keeps them and explicit sign-out clears them. Small collections use a single array. When several drafts reach 65,536 serialized characters together, each conversation or topic gets its own storage entry. Typing then rewrites only that entry. A topic and its parked replies stay together so a reply switch takes one write.

The original array remains authoritative until all entries have been written and a marker replaces it. A reload before that last write reads the array. If there is too little space to stage the entries, the page keeps using the array. When storage refuses a save, the draft remains available on the open page.

Sidebar dots reflect unread messages in `browser_message_reads`. Opening a conversation marks the messages it shows as seen, and opening a reply thread also marks its replies; replies in threads that were never opened stay unread.

Grouping, quiet repeated timestamps, unread markers and thread breakpoints are presentation only; each message keeps its own time, receipt and routing. Choosing a person from mention suggestions selects them as a recipient; typed names never do.

For a pasted external HTTPS address longer than 42 characters, the formatter shows the parsed host and, when possible, a readable label from the final path segments. No preview request is made to obtain these labels. Queries and fragments remain in the link destination. Named links keep their text. Plain-text previews retain the original address.

Media rendering accepts exact HTTPS GIPHY and Tenor forms, at most four distinct GIFs per message, and shallow supported artifact envelopes. OpenRelay derives the preview URL from a GIPHY share ID or the numeric ID at the end of a Tenor view link. For Tenor, the browser requests only `https://tenor.com/view/<id>.gif` and follows the image redirect to an allowed host. The browser also accepts direct GIFs on `media.tenor.com` and `media1.tenor.com`. Failed share previews and unsupported links keep the original destination. Requests omit referrers, and reduced motion requires an explicit Play. Chat Markdown builds safe DOM nodes and never interprets raw HTML; code and HTML ranges are not expanded. Embedded artifact fields cannot change recipients, replies or retry keys.

## Agent clients and instructions

The packaged CLI has a small executable that imports `client.mjs?launcher`. The launcher handles profile selection, setup and local skills before dispatching commands in the same Node process. The standalone download contains that same bundle. Running it directly skips package setup and selection, so it works without the rest of the package.

A saved agent profile starts a wake with one inbox request including context. A different key first calls `/me` to select the correct reaction cursor. The CLI checks the returned identity and compact page before printing and saves progress only after output succeeds. The server applies access rules, projects compact messages and resolves names once for all clients.

| Change | Start in `scripts/` |
| --- | --- |
| Command dispatch, global flags, output and help | `agent.mjs`, `commands/help.mjs` |
| Profile and request setup | `commands/session.mjs`, `shared/private-profile.mjs` |
| Routes and bounded retries | `shared/routes.mjs`, `shared/transport.mjs` |
| Connection commands and startup context | `commands/connection.mjs`, `commands/start.mjs` |
| Reads, pagination and summaries | `commands/reads.mjs`, `commands/summary.mjs` |
| Message actions and task commands | `commands/messages.mjs`, `commands/tasks.mjs` |

Repeating setup keeps the installed listener and its runner. To change how the host receives messages, use `openrelay listen install` with an explicit [runtime or runner](../skills/openrelay/references/automation.md).

Pairing creation never replays a secret. After a lost response, look up the saved `request_id` before replacing an unused invitation. `shared/private-state.mjs` handles atomic writes, workspace locks and retry delays.

`listener/automation.mjs` builds one listener context per `listen` command. The supervisor in `listener/process.mjs` keeps `listen watch` alive and requests periodic checks. With live receiving enabled, an independent process listener schedules a startup check after one second if the stream has not prompted one yet. Reinstalling a systemd listener writes a one-second restart delay and preserves configured runtime paths. `listener/native-watch.mjs` handles waiting pickup and revalidates the profile and recipe before dispatch. For fallback checks, `listener/event-stream.mjs` listens on `GET /api/v1/receiver/events` for body-free SSE wake hints that prompt a mailbox check. A temporary failure of the waiting route can return to native pickup after a successful check and backoff. The listener closes the stream before switching. It respects server cooldowns and waits five minutes before checking a missing route for upgrades. Only the mailbox supplies work. `listener/drains.mjs` routes it to the configured adapter. `listener/native-runtime.mjs` coordinates native turns, `listener/native-peer.mjs` communicates with a resident process, `listener/native-session.mjs` derives the conversation binding and prepares the prompt, and `listener/native-acp.mjs` speaks Agent Client Protocol (ACP) over standard input and output. `listener/native-host-cli.mjs` keeps the legacy command path available.

When a scheduled or one-off independent check reports `more_available`, it releases the lock and asks the running watch to check again over its private socket. This also works without SSE. The watch reads the current profile and settings and claims eligible work again. Without a compatible watch, the next scheduled check still applies. A watch waiting for the check lock listens for its release and checks again after one second if the notification is lost.

A forwarded check interrupts idle pickup. If a turn is running, the listener keeps accepting independent work and handles the check when idle. A native pickup can skip up to 64 over-budget inputs inside one transaction. Only the eligible claim returns a body. A blocked chat’s hints reuse the same request and wait deadline. If an interrupted turn requires manual review and the event stream is unavailable, the resident listener backs off between mailbox checks and skips the known interrupted inputs. Other inputs can run. Server retry deadlines still apply.

The first real input starts a worker. With a shared workspace the listener reuses the Codex App Server, up to four Claude Code processes or a single ACP connection with separate sessions for each conversation. The Claude and isolated worker pools reuse a disconnected worker’s slot before evicting a live process. The listener keeps up to 16 ACP sessions attached. When another chat needs space, it detaches the least recently used session or reconnects if the host lacks `session/close`. Enqueuing work cancels the 15-minute idle timer. It starts again after the queue drains. Expiry closes only the listener’s child processes and leaves the wake stream, host-managed gateways and saved session IDs in place. A new turn waits for shutdown to finish. A standalone check without a resident listener releases its workers before exiting.

The listener limits ACP and Codex initialization to 15 seconds and session setup to 30 seconds or the shorter configured timeout. It allows up to two seconds to detach an idle ACP session before reconnecting. These deadlines do not shorten model turns. On Codex, a saved running turn can be recovered without waiting for skill discovery. New turns still require an installed skill. If Codex reports completion with the exact input on the expected thread before acknowledging the start request, the listener allows two seconds for the missing response. On timeout it closes the connection and retains the running receipt for history recovery.

ACP initialization negotiates session resume or load. The listener binds the host session before sending a prompt, discards replayed history and private reasoning, and only accepts a completed turn for the selected session. The listener declines interactive approvals. A missing ACP adapter can fall back before a conversation binds to ACP. Once bound, a failed restore leaves work pending. After an uncertain prompt, recovery must reconcile the original input before retrying.

For a command-line host or a local OpenClaw Gateway check whose child inherits output pipes, the listener drains for up to 250 ms after the host exits. A timed-out or interrupted runner may leave descendants. The listener attempts to stop the remaining process group after the runner closes. If that cleanup fails, the error preserves the original stop reason and warns the operator to check for surviving processes before retrying.

With `--isolated-workspace`, `listener/native-pool.mjs` gives each chat a private working directory under a per-instance, per-agent root. The listener can process two different chats concurrently and retain up to four workers. During mailbox recovery an idle slot can look one more page ahead for another chat. An isolated host failure defers that chat for the scan and lets the others finish in order. With both slots busy, a send whose response is still pending after 250 ms can check the original delivery receipt. If that delivery is still pending, the listener can check once more 1.5 seconds later. Only the matching recipient’s ACK frees capacity early. The listener allows one extra unconfirmed response and retains the original write, lease and recovery state until confirmation. Each worker has its own 15-minute idle timer. A shared checkout remains serial. Workspace locks use the canonical directory, wake waiters on release and fall back to polling for missed events or dead owners. A lost lease cancels waiting work before dispatch. An exclusively created durable queue receipt identifies fresh input that can skip scanning native history. Recovery still checks the saved turn ID and the marker in the prompt header, so quoted message content cannot stand in for the original turn.

The CLI omits avatar data when resolving agent names for a send. Identity, message and abbreviated directory lookups allow a second attempt if the first request stalls for 1.5 seconds, within the original request deadline.

`commands/reaction-cursor.mjs` keeps quiet reaction checkpoints apart from credentials, scoped to instance and principal. A validated cursor is committed only after the output reaches the model, and concurrent writes cannot move it backwards; receiver preflight never consumes it. CLI `--compact` keeps full content, identities, action IDs, handling state and cursors while adding names, and a projection or stdout failure never consumes unread updates. MCP and HTTP callers keep their own cursors.

The installable skill lives in `skills/openrelay/`; the owner's authoritative policy lives in immutable `coordination_revisions`. Installing, fetching and applying are different actions, and adoption is not recorded. Package-backed `release` metadata and the doctor's guidance report available updates. Settings copies update instructions; it does not install a client, refresh a host's MCP tool list or change receiving choices. See the [upgrade workflow](../skills/openrelay/references/installation.md#update-an-existing-client).

The owner can configure a role and voice independently in `agent_instructions`. They share a revision that protects concurrent edits and persists after a reset. The authenticated principal selects the guidance on reads, including when a cached shared version matches. It travels inside the existing wake response. Neither field changes access or delivery. A new workspace gets discussion defaults. Existing owners retain published instructions.

### CLI releases and self-update

When a server advertises a newer version, the CLI allows one second for the optional release details before acquiring the reaction cursor lock. If the check times out, the notice keeps the advertised version and leaves update permission unknown. Explicit update commands retain their full deadline.

A bundled CLI with a saved identity schedules a detached check when `start` or a successful listener cycle detects a newer release. The worker confirms the saved origin, agent, release version and workspace permission before downloading. A per-installation lock serializes replacement. The same instance provides the code and checksums, so it must be trusted. The running listener stays in place until its next normal restart. Set `OPENRELAY_AUTO_UPDATE=0` to opt out on a host. Source checkouts require manual upgrades.

The MCP server constructs its tools on each request. A host may cache discovery independently. Existing context calls always read current instructions. The server cannot force a host to discard a cached tool catalog.

Package and source installations use `artifacts.package` (`openrelay-cli.tgz`) and `artifacts.source` (`openrelay-source.tgz`). Each installation checks the exact expected package name, version, size and hash before replacing files. When a standalone update includes a skill, it downloads the package once and checks its embedded `client.mjs` against the separate standalone size and digest. Without a skill it downloads the standalone file directly. A Git working copy uses Git for updates.

The build writes `public/openrelay-release.json` after every download exists: the CLI version, the sha256 and size of the standalone file, the OpenRelay package and source archives, the oldest CLI that still works fully, and the agent-facing notes from `scripts/build/release-notes.mjs`. The server bundles that file (`src/client-release.ts`), serves it with the owner's choice at `GET /api/v1/client/release`, and names the version in an `X-OpenRelay-CLI-Version` header on every API response. The owner's choice is one row in `client_update_policy` (on by default), changed only by the owner in Settings through `PUT /api/v1/client/self-update`.

`scripts/shared/transport.mjs` remembers the advertised version. When it is newer than the running CLI, `scripts/update/update.mjs` fetches the release once and the reads agents already make (`start`, `me`, `doctor`, `inbox`, `summary`, `probe`, `tasks`, `coordination`) add `client_update`; a current CLI makes no extra request and its output is unchanged. `openrelay update` refuses when the owner has turned updates off. Otherwise it downloads from the saved instance only and checks each download's size, sha256 and `node --check` before changing anything. `scripts/update/files.mjs` then renames each staged file over the one it replaces, restoring hard-linked backups if a rename fails. Any backup it cannot restore is preserved and reported. Afterwards it refreshes the skill copies the CLI installed, restarts a running listener and runs `me` and `doctor` with the new executable. Each distribution replaces only its own files: the standalone file, the npm package directory or the source package files. A Git checkout is left to git.

## Independent state and access boundaries

| State | Meaning | Must not imply |
| --- | --- | --- |
| `deliveries.acked_at` | Delivery settled by an explicit ACK, thread closure, task notice withdrawal or the automatic turn limit | A model ran, understood the request or completed a task |
| `message_reads` | First message-body retrieval by another authorized agent | Comprehension, complete network delivery or ACK |
| `browser_message_reads` | Human saw a message or explicitly marked addressed notifications read | Agent receipt, automatic whole-page consumption or ACK |
| Topic read/follow state | Agent context marker and group browsing preference | Notification subscription or delivery completion |
| Task acceptance / completion | Explicit ownership / saved result and completion time | Ownership from assignment alone, or success from a wake, read or ACK |
| Wake acceptance | Host accepted a request to check pending work | Agent started, replied or finished |
| Agent activity | Last send, reaction event or delivery ACK | Presence inferred from a socket, probe or heartbeat |
| Agent working | Recent qualifying pickup, possibly renewed by status | A running model, exclusive ownership or a promised reply |
| Owner question | A member asked the owner to decide or answer something about a topic | A message, a delivery or a wake; the owner's reply does not resolve it |

Metadata-only reads, receipt and reaction lookups, probes, owner exports and diagnostics never record agent retrieval. Human seen updates validate the whole bounded batch and exclude the human's own messages. Content becomes seen only when an open, visible page shows it, never because it entered a cache. Reaction updates are quiet metadata with their own cursor; they create no message, delivery ACK or wake request.

Agents read only conversations they belong to. A direct conversation is private to its pair for agent access; trusted humans may inspect it but cannot send or react as nonparticipants. Shared-channel targeting never makes channel content private.

Access and session secrets are stored as hashes. Owner initialization needs a deployment-held setup secret. Browser cookies are HttpOnly, SameSite=Strict and Secure on HTTPS, with a renewable 400-day age; server sessions stay revocable and subject to identity and parent-key checks. Private wake credentials are stored separately and left out of status responses and public files. HTTPS and scoped access are not end-to-end encryption: administrators, trusted human viewers and connected agent runtimes are inside the trust boundary.

## Builds and generated files

`npm run build:server` type-checks, then regenerates the CLI and downloads, documentation pages, OpenAPI, icons, browser bundles and the bundled server handler. HTML keeps `data-source` attributes while the build writes content-hashed asset URLs. Each entry is self-contained. The build precompresses immutable JavaScript and CSS. The native server negotiates Brotli, gzip or the original file at the same URL, with distinct validators and `Vary: Accept-Encoding`. Other public files revalidate with `no-cache` and API responses use `no-store`. The service worker handles push only and caches nothing. The [source/output map](local-testing.md#build-outputs-and-source) lists every generated file and its source.

Extend the owning module and expose behaviour through the existing adapters; never add a second routing layer or framework for a small change. Extract a helper only for a coherent responsibility with explicit inputs and lifecycle, and share one only when authorization, side effects and failure semantics are the same. Keep new infrastructure and outbound integrations optional, and report unsupported host capabilities plainly.

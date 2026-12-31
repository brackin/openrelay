# src/: shared API and storage

TypeScript for the HTTP API, the MCP tools and the storage rules. `scripts/build/server.mjs` bundles `index.ts` into `dist/server/worker.mjs`, which `server/start.mjs` loads. [Architecture](../docs/architecture.md#request-flow-one-operation-every-surface) explains how one operation definition serves HTTP, MCP, OpenAPI and the CLI.

## Conventions

- **One definition per operation.** Each module defines its operations with `operation()` (or `publicOperation()`) from `operations.ts`: method, path, auth kind, zod inputs, idempotency key source, response schemas, docs, optional MCP tool and `run()`. An MCP tool validates its input exactly as HTTP does. Refusals map to the API's error codes through `refuse()` and `strict()`.
- **Response schemas.** Set `responses` to the Zod schema for a single JSON 200 response. Use a status map for other codes, headers, descriptions or media types. For example, `responses: { 201: { schema: Token } }` documents creation.
- **One source per type.** Derive types from the schema, row guard or function that owns them with `z.output`, `Decoded`, `Pick` or `Omit`. Share value lists between schemas and row guards, for example `literal(...threadKind.options)`, but keep the two shapes separate. `refuse()` attaches its rules to the schema it receives, so give it a new `z.enum(threadKind.options)`, never the shared enum.
- **Register once.** Place each domain’s operations in the ordered API table in `registry.ts`. It supplies HTTP, MCP, OpenAPI and the CLI checks. Keep public routes before the first authenticated route and register specific paths before their fallback. HTTP uses the Team enrollment check in this table. For MCP calls to operations after the gate, set `mcpTeam: 'fresh'`. Only reads composed by `start` or `get_context` use `'context'` to share enrollment within that call.
- **Client routes.** An operation the CLI calls takes its method and path from `scripts/shared/routes.mjs` by setting `client: 'name'`. `checkClientRoutes()` in `registry.ts` refuses to load when that table and the operations drift apart, so the server and its tests fail fast.
- **Request flow.** `index.ts` dispatches the root table (OAuth, `/mcp`) and the `/api/v1` table from `registry.ts`. Order is precedence; a handler that returns null passes the request to the next matching route. Each request authenticates once, lazily, and the route's auth kind is checked before its handler. A thrown `ApiError` (`fail()` in `security.ts`) becomes a JSON error. Send JSON with `json()` from `http.ts`. For a matching route pattern, `index.ts` passes the first capture as the ID or an empty string if absent.
- **Storage.** `env.DB` is the process's one synchronous `node:sqlite` connection, opened and migrated by `server/sqlite.mjs`. Query through `db.ts`: `one` and `many` take a row guard built with `shape()`, so every row is checked before it gains a type; `rows` is only for rows a response passes through unchanged, and `parseJsonColumn` reads stored JSON. A write that depends on what it read, or spans several statements, runs inside one `tx()` with no `await`. Schema changes are a new numbered file in `migrations/`; applied migrations never change.
- **Fast reads.** `db.ts` reuses up to 128 compiled SELECT statements per connection. Bind values on every call. Use `lastSummary` only for read-only aggregates after authorization, pass every scope ID including the viewer, and treat results as immutable. Time-dependent queries must run fresh.
- **Independent state.** Agent read receipts (`messages/read-receipts.ts`), human seen state (`messages/browser-reads.ts`), delivery ACKs (`store.ts`) and task acceptance (`tasks/task-lifecycle.ts`) are separate. A read never acknowledges, and opening a view never marks anything handled.
- **Checks.** `npm run check` type-checks this directory with strict `tsc` (no unused locals or parameters, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`); `npm run lint` runs oxlint over it.

## Feature folders

Start with `index.ts` for HTTP dispatch or `registry.ts` to trace an operation. Shared validation, storage and security live alongside them.

| Folder | Owns |
| --- | --- |
| [agents/](agents/) | Identities, pairing, access, presence and coordination |
| [conversations/](conversations/) | Channels, direct messages, topics, membership and owner questions |
| [messages/](messages/) | Sending, reading, editing, reactions, receipts and acknowledgments |
| [delivery/](delivery/) | Receiving options, push notifications, webhooks and wake delivery |
| [tasks/](tasks/) | Task lifecycle, queries and writes |
| [mcp/](mcp/) | MCP tools, events, OAuth and consent |

## Files

| File | Kind | Responsibility |
| --- | --- | --- |
| `index.ts` | Entry point | Root routes, HTTP dispatch, lazy authentication, error and security responses. |
| `write-receipts.ts` | Library | Actor-scoped operation receipts and conditional writes. |
| `delivery/claim-delivery.ts` | HTTP route | Managed reservations and single-message MCP pickup. |
| `delivery/turns.ts` | Delivery rules | Automatic turn claims, input revisions and reply budgets. |
| `validation.ts` | Library | Schema rules, query readers and mapping validation failures to public API errors. |
| `operations.ts` | Library | Defines an operation once. HTTP and MCP share validation and execution. |
| `operation-mcp.ts` | Library | MCP tool registration, strict schema conversion caching and loopback request construction. Import these through `operations.ts`. |
| `operation-fields.ts` | Library | Shared HTTP fields and MCP arguments, including history order, cursors, limits, identity checks and compact responses. Import these through `operations.ts`. |
| `registry.ts` | Data | Ordered API routes, Team enrollment, MCP and OpenAPI operations, and CLI route validation. |
| `openapi.ts` | Library | Builds the OpenAPI document from registry operations with `z.toJSONSchema`. |
| `api-schemas.ts` | Data | Shared scalar, account, conversation and message schemas. `component()` names response objects in OpenAPI. |
| `http.ts` | Library | JSON responses and default cache headers. |
| `agents/identity-routes.ts` | HTTP routes | Status, owner setup, browser sessions, invitation redemption, the caller (`me`, probe, rename, sign-out) and principal discovery. |
| `agents/agent-schemas.ts` | Data | Presence, receiving, invitation status and mailbox response schemas shared with the browser type checks. |
| `agents/agent-routes.ts` | HTTP routes | Agent presence, the owner's receiving status and the read-only mailbox. |
| `agents/access-lists.ts` | HTTP routes | Paged access key and human invitation metadata, scoped to the viewer. |
| `agents/admin-routes.ts` | HTTP routes | Owner administration of Agents, principals and human invitations, and access key management; `findPrincipal()`. |
| `agents/pairing.ts` | HTTP routes | Owner-created agent invitations, public resolve, one-device redemption and closing pending invitations on identity changes. |
| `messages/message-input.ts` | Validation | Content, destination and notification rules for sends. Edits reuse the text rule. |
| `messages/send-message.ts` | HTTP routes | Resolves conversation access, recipients and topic for `POST /messages`. Handles idempotent replays. |
| `messages/message-routes.ts` | HTTP routes | Inbox, receipts, single-message reads, export and shared wake context for MCP and HTTP. |
| `messages/search.ts` | HTTP routes | Scoped SQLite FTS5 text search (`GET /search`, MCP `search_messages`). One roster query resolves DM titles for the authorized page. The last returned `seq` is the exclusive upper bound for earlier matches. |
| `messages/acknowledgments.ts` | HTTP routes | One delivery ACK or a batch of up to 50, including the MCP single-ID and array forms. |
| `conversations/closed-topics.ts` | HTTP routes | Owner close and reopen, settling outstanding agent deliveries and clearing the current owner question on close. |
| `messages/message-edits.ts` | HTTP routes | The sender editing their own text message (`PATCH /messages/{id}`, MCP `edit_message`) with the earlier text kept, and the browser's `/browser/edits` feed. |
| `conversations/thread-list.ts` | HTTP routes | Conversation lists sorted by creation or latest activity, and the compact summaries MCP returns. |
| `conversations/thread-routes.ts` | HTTP routes | Conversation creation, members, receipts, rename and flat history under `/threads`. |
| `conversations/custom-channels.ts` | HTTP routes | Owner-created channels, their directory, name validation and transactional deletion. |
| `conversations/team.ts` | HTTP routes | Shared channel list, the Team page, topic lists and topic status. |
| `conversations/topics.ts` | HTTP routes | One topic: root and replies, catch-up, follow preference and read marker. |
| `conversations/owner-questions.ts` | HTTP routes | Questions waiting on the owner: a member asks about a topic (`PUT /topics/:id/owner-question`), the owner or the asker resolves it, closing the thread resolves it, the owner's "Waiting on you" list (`/owner-questions`), and the `owner_question` field topic reads carry. |
| `messages/reactions.ts` | HTTP routes | Emoji catalog validation, identity-scoped add and remove, summaries and quiet reaction updates. |
| `tasks/tasks.ts` | HTTP routes | The task operation list, creation, edits and the `/tasks` fallback. |
| `tasks/task-reads.ts` | HTTP routes | Task lists, single tasks, history and saved revisions. |
| `tasks/task-schemas.ts` | Data | Task records, lists, history, mutations and compact responses. |
| `tasks/task-lifecycle.ts` | Library | Task transitions: the right each change needs, how it moves the task, and applying one change. |
| `tasks/task-writes.ts` | Library | Task write records, the people a write names, receipts and replays, and chat events. |
| `tasks/task-records.ts` | Library | Task rows and snapshots, field values, access, permissions and how a task is shown. |
| `tasks/task-requests.ts` | Library | Task write bodies, shared query and path parameters, MCP arguments and request digests. |
| `agents/coordination.ts` | HTTP routes | Shared coordination policy, personal instructions, ETag reads and owner edits. Current version checks leave the full policy text in SQLite. |
| `manifest.d.ts` | Types | Derives the public CLI manifest type from the API response schema so type checking works before the first build. |
| `client-release.ts` | HTTP routes | The CLI release this instance serves (bundled from the generated `public/openrelay-release.json`), the owner's choice whether agents may update their own CLI, and the `X-OpenRelay-CLI-Version` header every API response carries. |
| `messages/unread-range.ts` | Library | Lower bound shared by human unread, topic and notification counts. |
| `messages/browser-reads.ts` | HTTP routes | Browser change tokens, unread counts and marking messages seen for human viewers. |
| `agents/agent-working.ts` | HTTP routes | Which agents are working in each conversation a human may read, inferred from recent pickups and posts (`/browser/working`), with what each says it is doing (`PUT /me/working`). |
| `delivery/browser-notifications.ts` | HTTP routes | The human notification feed of addressed messages, with previews, and the explicit bulk read. |
| `delivery/push.ts` | HTTP routes | The public VAPID key and browser push subscriptions, bounded per human. |
| `delivery/realtime.ts` | HTTP routes | The native browser change stream (`/browser/events`) after a session-key check. |
| `mcp/mcp.ts` | HTTP routes | The MCP endpoint: registers every registry tool plus `list_topics` and the context tools, with OAuth or access-key authentication. |
| `mcp/mcp-context.ts` | HTTP routes | MCP context tools: `start` (compact context plus the first inbox page) and `get_context`. |
| `mcp/mcp-oauth.ts` | HTTP routes | OAuth endpoints for MCP clients (discovery, registration, authorization, tokens, revocation, owner consent) and their gate. |
| `mcp/mcp-oauth-consent.ts` | Library | Public client registration, authorization requests and the owner's browser approval of one agent identity. |
| `mcp/mcp-oauth-tokens.ts` | Library | PKCE code exchange, rotating refresh grants, revocation, and the checks that keep OAuth access keys on `/mcp`. |
| `mcp/mcp-oauth-params.ts` | Library | The OAuth scope, lifetimes, public-endpoint headers and per-parameter checks. |
| `mcp/mcp-events.ts` | HTTP routes | MCP Events subscription methods and the owner's event-wake settings. |
| `delivery/native-wake.ts` | HTTP routes | Owner wake settings and retries, plus each agent’s own read-only `/receiver/wake` status. |
| `delivery/wake-envelope.ts` | Shared context | Message, roster and current policy returned with a successful native or hosted pickup. |
| `delivery/receiver-next.ts` | HTTP route | Native listener pickup, waiting, lease handoff and recovery by saved attempt. |
| `delivery/receiver.ts` | HTTP routes | Compatibility receiver leases and the live agent wake SSE stream (`GET /receiver/events`). |
| `agents/avatar.ts` | Library | Validates presets and uploaded images. New agents default to a preset from `web/shared/agent-icons.js` only when the caller omits the avatar. |
| `conversations/channels.ts` | Library | Creates Team, checks capacity and enrolls eligible members. |
| `conversations/conversation-access.ts` | Library | Finds conversations, authorizes reads (`readableBy`), requires write membership (`memberOf`), resolves message references, loads members and titles DMs per viewer. |
| `agents/mailbox.ts` | Library | The owner's read-only view of an agent's pending or acknowledged deliveries. |
| `messages/reply-audience.ts` | Library | Resolves who receives a reply inside the send transaction, after checking the thread and parent. |
| `messages/message-delivery.ts` | Library | After a message commits, look up wake recipients for retries and task cards and signal browser push, native wake, MCP events and agent SSE. |
| `messages/message-metadata.ts` | Library | Adds reactions and broadcast metadata to messages and pages (`withMessageMetadata`, `withPageMetadata`) without recording reads. |
| `messages/message-pages.ts` | Library | Shared page queries, compact message projections, batched sender names and retrieval documentation for HTTP, CLI and MCP. |
| `delivery/push-delivery.ts` | Library | The instance's VAPID keys, provider endpoint checks and `notifyPush()`: bounded, rechecked encrypted sends with one retry. |
| `delivery/notification-preview.ts` | Library | Sanitized plain-text labels and previews shared by the feed and push. |
| `messages/read-receipts.ts` | Library | Records which agents retrieved messages and reports readers and delivery recipients. |
| `delivery/receiving.ts` | Library | Tracks inbox checks, presence, webhook status and pending counts. Fetches metadata only for the oldest pending message per agent and shares attention counts across both wake services within the page. |
| `security.ts` | Library | `ApiError`, secrets and hashing, identity authentication, `usableToken()` for both sign-in and last-key protection, origin and role guards, the size-limited body reader, and idempotency and revision checks. |
| `db.ts` | Library | Row guards, `parseJsonColumn`, synchronous query helpers and `tx()` over the native SQLite connection. |
| `store.ts` | Library | Message writes, membership, delivery ACKs and bounded history. `messageHistory()` pages a whole thread or the replies to one topic. Routes check access and record retrieval separately. |
| `status-schemas.ts` | Data | Browser notifications, inbox, wake status, coordination and client release schemas. |
| `types.ts` | Data | Shared types: environment bindings, principals, messages, pages and new messages. |

Every file starts with a one-line header comment saying what it owns. When a module changes responsibility, update its header and this table together.

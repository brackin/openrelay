# server/: native Node.js host

One Node.js 24 process with SQLite runs locally or behind an HTTPS proxy (see the [Google VM deployment guide](../deploy/google/README.md)). `start.mjs` loads the bundled shared handler from `dist/server/worker.mjs`, so run `npm run build:server` after changing `src/`.

## Conventions

- `assets.mjs` serves only allowlisted top-level files, hashed bundles, preset avatars and skill references. Hashed bundles return 406 if the client refuses every available encoding. HEAD reports the selected representation’s size. Each host keeps up to 128 content ETags. It checks the opened file’s device, inode, size and nanosecond modification and change times before reusing a validator for HEAD or a matching conditional request. File bodies stay out of the cache.
- Every outbound webhook (wake dispatch and MCP event callbacks) goes through `webhook-fetch.mjs`, which pins DNS to public addresses and bounds size and time. After validating all answers on each request, it prefers IPv4 and keeps at most one alternate in the same address family. If the first TCP connection fails or stalls for 250 ms, Node can try that alternate before sending a single HTTPS request. The original hostname, certificate checks and overall deadline still apply.
- Settling a delivery checks only that recipient’s subscriptions. MCP lease bookkeeping leaves cached workspace summaries valid. Subscriber counts can be reused only for the same recipient, batch and database revision.
- Only one server process may use a database file. `tx()` in `sqlite.mjs` runs a synchronous function in one `BEGIN IMMEDIATE` transaction; never `await` inside it.
- During shutdown, `close()` stops listening and rechecks for idle keep-alive connections as responses finish or disconnect. It defers that check while another reply is buffered, including pipelined replies. Unfinished connections still have a three-second grace period. Keep handlers and background work tracked separately so storage stays open even after a disconnect.
- Every module carries `// @ts-check` and is checked by `config/tsconfig.node.json`. The launcher imports the worker dynamically so `npm run check` works before a build. Modules imported by `src/` also run under the strict `tsconfig.json`.
- Launch either distribution with `node server/start.mjs --local`. A managed service starts without the flag and supplies its environment separately.
- Start the server locally as described in [local development](../docs/local-testing.md#native-server); environment variables are listed there.

## Files

| File | Kind | Responsibility |
| --- | --- | --- |
| `start.mjs` | Entry point | Process entry: reads the environment (mapping legacy `AGENTGRAM_*` names), reads the packaged revision when present, loads the bundled worker and wires the database, assets and signals into the server. |
| `app.mjs` | Adapter | Connects Node HTTP to the shared worker, storage and services. Aborts held pickups on disconnect and drains buffered responses on shutdown. A stalled SSE connection stops reading ahead. If its queue fills, the hub aborts the stream to release both the socket and the subscription slot. |
| `assets.mjs` | Library | Allowlisted static public asset server with Brotli/gzip negotiation and content-ETag caching. |
| `sqlite.mjs` | Adapter | Opens the native SQLite connection with WAL and foreign keys, runs `tx()` transactions and applies migrations. |
| `sse-hub.mjs` | Library | Separate body-free streams for browser `change` events at `/api/v1/browser/events` and per-agent `inbox` events at `/api/v1/receiver/events`. Pending requests to `/api/v1/receiver/next` share agent stream limits. Acknowledgments and the first waiting recipient wake immediately. A [broadcast](../tests/performance/reply-latency.md#broadcast-pickups) releases up to four more waits per event-loop turn. Targeted wakes look up the recipient’s streams directly. Broadcasts and heartbeats visit every stream. Each SSE batch checks authorization once per selected token. Both hubs limit connections, debounce bursts, evict slow clients and drain on shutdown. |
| `wake-queues.mjs` | Library | Initializes and renews native and MCP queues. Preserves the provider’s retry deadline for the same agent and callback after disconnect, expiry or key rotation. |
| `wake-settlement.mjs` | Library | Advances eligible wake deadlines after a batch is handled, including recovery after restart. |
| `outbox.mjs` | Library | Shared agent checks and pending batch selection for native and MCP wakes. Every poll checks deadlines when a slot is free. The timer compares elapsed time so a wall-clock change cannot hide an earlier wake. Idle polls repeat queue maintenance only after database writes, a clock correction or a cleanup deadline. Webhook queue with [deadline scheduling](../tests/performance/wake-deadlines.md), [four concurrent slots per transport](../tests/performance/wake-slots.md), leases, timed sends, acceptance, backoff and final failure. |
| `mcp-event-protocol.mjs` | Library | Validates subscription inputs and callback challenges. Defines the event schema and signed headers. |
| `mcp-event-delivery.mjs` | Library | Sends signed verification challenges and delivers inbox events using the shared outbox. Shares [available callback slots](../tests/performance/wake-slots.md) across agents when several subscriptions are due. Checks grants, pending messages, leases and retry limits before [counting the batch](../tests/performance/mcp-event-backlog.md) for a new or refreshed event. |
| `mcp-events.mjs` | Library | Manages MCP inbox.ready subscriptions, callback verification, renewal and secret rotation. |
| `wake-dispatcher.mjs` | Library | Coalesces pending wakes, enforces provider limits and accepts HTTP 200. A manual retry advances the timer as soon as the queued request commits. Claude gets fixed text. Grok Bot and signed HTTPS webhooks get batch counts and the policy version without message content. |
| `wake-target.mjs` | Library | The one native wake target check (Grok Bot Routine, Claude routine Fire URL, or canonical public HTTPS webhook with signing secret), shared by the wake dispatcher and the configuration API in `src/delivery/native-wake.ts`. |
| `webhook-fetch.mjs` | Library | Validates webhook URLs and performs bounded HTTPS requests that refuse private or reserved addresses. |

[Architecture](../docs/architecture.md#delivery-and-wake-ups) explains how the outbox engine and its two transports fit together. Keep each file's header comment and its row here in step when a module changes responsibility.

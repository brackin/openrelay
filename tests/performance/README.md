# Measuring OpenRelay performance

Use Node 24. Install the [test prerequisites](../../docs/local-testing.md#checks) and run `npm ci` and `npm run build:server` in each clean checkout. Run from the repository root. Browser benchmarks and visual snapshots serve the existing assets in `public/`. Rebuild after changing the UI. These fixtures use temporary storage and synthetic identities. They need no instance profile or model key.

See [OpenRelay responsiveness](responsiveness.md) for chat, task navigation, static transfers, emoji search, request validation and native Codex startup.

When several linked Git worktrees share a machine on macOS or Linux, use `python3 scripts/benchmark.py tests/performance/request-cost.mjs` in place of `node tests/performance/request-cost.mjs` for each competing run. Node options such as `--test` go before the script path. The launcher waits on a shared file lock and starts Node when the previous run exits. Interrupting the holder releases the lock automatically. Leave the lock file in place. Direct Node commands and independent clones do not participate.

For SQLite measurements, query `SELECT sqlite_version()` on the fixture connection before timing. A dynamically linked runtime can load a different library from the one in `process.versions.sqlite`. Check the query plan on the CI runtime if it differs.

To measure a change, build the last known good version and the candidate in separate local checkouts. Record the commit or archive version for each. Some historical measurements refer to commits outside the distributed source history. Copy the candidate's `tests/performance/` directory into the baseline checkout. Run one benchmark at a time on a quiet machine. Alternate the order of the builds on successive runs. Use the same Node, SQLite and Chromium versions and compare distributions, request counts and storage operations. Timings are observations. The regression tests check behavior without imposing wall-clock performance thresholds on slower hosts.

| Question | Benchmark or focused check |
| --- | --- |
| How do HTTP, MCP HTTP and stdio, and the three CLI forms compare on large accounts? | [Agent clients](agent-clients.md) |
| How does large history affect fresh replies, human unread counts and agent task lists? | [Workspace reads after a reply](history-reads.md) |
| What does refreshing or reopening a long two-person topic cost? | [Topic status and seen replies](history-reads.md#topic-status-and-seen-replies) |
| How do DM search and receiving status scale with workspace size? | [Workspace reads](workspace-reads.mjs) compares three and 199 idle agents, then 50 matches in one DM or across 50 DMs, with and without large avatars. |
| How much do linked tasks, long descriptions and deep history pages cost? | `node tests/performance/task-reads.mjs` checks 50-item lists and the first and last pages of a 50,000-revision task through the authenticated API. |
| How much does a typical authenticated request cost? | `node tests/performance/request-cost.mjs` measures 11 routes and SQLite prepares per call. See [measurements](responsiveness.md). |
| How long does shutdown take with a request in progress? | `node tests/performance/shutdown.mjs` measures [keep-alive shutdown](#keep-alive-shutdown). |
| How much does it cost to show who is working after multiple agents check their inboxes? | [Working statuses](agent-working.md) |
| When does a stored wake become deliverable? | [Deadlines](wake-deadlines.md) and [callback concurrency](wake-slots.md) |
| How long does a warm listener take to prompt the agent and save its reply? | [Native reply latency](reply-latency.md) |
| How soon can a sender and the first listener receive a response to a broadcast? | [Broadcast pickups](reply-latency.md#broadcast-pickups) |
| How much work does an MCP poll do while a receiver is busy or retrying? | [MCP event backlog](mcp-event-backlog.md) |
| How much does unrelated history cost hosted MCP receivers? | [Hosted wake costs](hosted-wake.md) |
| How much time does the first inbox wake add? | [First inbox page](wake-start.md) |
| How many SQLite commits does a batch need? | [Acknowledgments and rollback](batch-ack.md) |
| How much do unrelated agents affect closing a topic? | [Topic closure and delivery settlement](topic-close.md) |
| How expensive are metadata and history reads? | [Message batches](message-batches.md), [peer reads](peer-reads.md) and [quiet reaction updates](reaction-updates.md) |
| What is the cost of the sidebar and badge? | [Member totals](thread-counts.md), [activity pagination](thread-activity.md) and [notification summary](notification-summary.md) |
| How much does an agent check-in add to the next owner refresh? | `node tests/performance/agent-checkins.mjs` times the unread and badge requests together after each probe or context write and again without a write. It checks identical responses at 1,000, 10,000 and 100,000 messages. |
| When does a human see the first Team message? | `node tests/performance/chat-startup.mjs` times sign-in and restoration with 100 ms of added API latency. Compare the median of each set of three loads and check the signed-out request list separately. |
| How many requests follow an arrival or scroll? | `OPENRELAY_SYNC_BENCH=1 node --test tests/browser/chat/chat-sync-cost.test.mjs` on the candidate |
| How quickly does chat recover from a dropped connection? | `node --test tests/performance/chat-reconnect.mjs` compares healthy, slow, offline and interrupted event streams with and without a stalled change snapshot. |
| How much does Chat download for a new message? | [Receipt and full sync traffic](receipt-refresh.md) |
| How quickly does a saved link open and a sent message appear? | [Direct links](direct-open.md) and [sending](chat-send.md) |
| What happens when a long transcript changes? | [Desktop and phone layout](transcript-paint.md) |
| How much history survives a switch, and how long does reopening block input? | [Conversation previews](transcript-preview.md) |

For the reconnect comparison, run `node --test tests/performance/chat-reconnect.mjs` three times per build. Compare medians of `firstFrameMs` from immediately before posting a marker to the first animation frame with it in Team. Each trial starts with 20 messages. The offline cases post the marker just before restoring Chromium’s network. The stream cases close only the event socket. A stalled case withholds the previous change response on a separate socket, or the Team response in `stream stalled transcript`. Slow cases delay each snapshot and Team response by 250 ms. `snapshotMs` lists the start times of subsequent snapshot requests through idle. The benchmark leaves the app’s timeouts and reconnect jitter intact.

On macOS arm64 with Node 24.23.0 and Chromium 141.0.7390.37, the stalled transcript took 19,030 ms on `a9a429b` and 1,115 ms with reconnect cancellation across three alternating runs. Healthy delivery took 33 ms on both builds. With 250 ms of added latency per read, the medians were 556 and 564 ms. The [arrival tests](../browser/chat/realtime-arrivals.test.mjs) hold a simultaneous send open and check that recovering the transcript sends the message only once.

The individual notes compare isolated changes. The combined release includes both the index and page selection, as well as both callback scheduling changes. Their savings overlap. Re-measure the whole path instead of adding individual time savings. A callback that started and an acknowledgment that was stored are distinct milestones. These fixtures cannot predict provider inference time.

Run `npm run verify` on the unmodified release checkout to check correctness, generated artifacts and the packaged server.

## Shared timing

Use [timing.mjs](timing.mjs) for repeated API operations. `measure` runs setup before each call and checks every result after stopping the timer, including warmups. It returns the first observation separately from the wall and main-thread CPU medians. `apiReporter` prints the runtime and medians for authenticated fixture reads, checking each response after the timer stops. Copy the timing helper with the benchmark for comparisons. Include [the project channel fixture](../helpers/project-channel.mjs) if the earlier checkout lacks it.

## Receiving status and DM search

Run `node tests/performance/workspace-reads.mjs` in both builds with the same [timing helper](timing.mjs). The owner reads status with both wake services present and no callbacks configured. An agent searches for 50 hits in one conversation or across 50 different peers. The fixture checks the order and titles on every request and repeats the searches with 60,000 characters of avatar text per principal.

These are median wall times in milliseconds across five alternating runs on macOS arm64 with Node 24.23.0 and SQLite 3.55.0. Each run takes the median of 31 authenticated requests after five warmups. The database is in memory. The timings exclude network and browser rendering.

| Request | `a9a429b` | With batched reads |
| --- | ---: | ---: |
| Receiving status for 3 agents | 0.280 | 0.163 |
| Receiving status for 199 agents | 10.725 | 1.761 |
| One DM | 0.294 | 0.308 |
| 50 DMs | 0.574 | 0.506 |
| One DM with large avatars | 0.285 | 0.269 |
| 50 DMs with large avatars | 1.363 | 0.510 |

A one-conversation search already read just one roster. The small extra cost in the no-avatar case came with a larger saving when results spanned many conversations. The [search tests](../core/chat/search.test.mjs) check that every visible page uses at most one roster query and keeps avatar text in SQLite. [Receiving tests](../core/agents/receiving-status.test.mjs) also cover configured callbacks, quiet messages, revocation and individual service failures.

## Task list and history reads

Run [task-reads.mjs](task-reads.mjs) with the [shared timing helper](timing.mjs) in both checkouts. The fixture checks complete 50-item lists, including permissions on a shared conversation and the length of every excerpt. It then reads a 20-item page at each end of one task’s 50,000 revisions. The history rows have minimal snapshots because the endpoint returns metadata only.

These are median wall times in milliseconds across five alternating runs on macOS arm64 with Node 24.23.0 and SQLite 3.55.0. Each run takes the median of 31 authenticated requests after five warmups. The baseline is `36485aa`. In-memory timings exclude disk, network and browser rendering.

| Request | Baseline | With bounded excerpts, page-local reads and a history seek |
| --- | ---: | ---: |
| 50 short tasks | 0.514 | 0.507 |
| 50 tasks linked to Team | 0.697 | 0.528 |
| 50 descriptions of 12,000 characters | 1.826 | 0.687 |
| Newest 20 revisions | 0.082 | 0.079 |
| Oldest 20 revisions | 1.307 | 0.075 |

The short list and first history page changed little. The largest gain came from seeking straight to the earlier revisions on the existing primary key. The [task tests](../core/tasks/tasks.test.mjs) check that plan and verify that revoking membership takes effect on the next request.

## Keep-alive shutdown

Run `node tests/performance/shutdown.mjs` in each built checkout. Each trial starts a fresh loopback server and calls `app.close()` with a GET inside the handler or a POST paused after one body byte. After 75 ms the benchmark releases the GET, completes the upload or disconnects. It checks the full status or setup response for successful requests and verifies storage closed.

The output gives five-trial medians in milliseconds from the start of shutdown to the client's complete reply or disconnect (`clientMs`) and to completion of `app.close()` (`closeMs`). Compare keep-alive with `Connection: close` for each method. On Node 24.23.0, keep-alive shutdown took about 3,006 ms on `d7639ac` even though the replies arrived in about 79 ms. Rechecking idle connections reduced it to 89 ms for GET and 87 ms for POST. These timings include the deliberate wait and local scheduling. They measure shutdown with one accepted request, excluding server startup and process exit.

Run `node --test tests/core/server/server-lifecycle.test.mjs` to check pipelining, slow readers, disconnects and the three-second cutoff for incomplete requests.

# Measuring OpenRelay performance

Use Node 24. Install the [test prerequisites](../../docs/local-testing.md#checks) and run `npm ci` and `npm run build:server` in each clean checkout. Run from the repository root. Browser benchmarks and visual snapshots serve the existing assets in `public/`. Rebuild after changing the UI. These fixtures use temporary storage and synthetic identities. They need no instance profile or model key.

See [OpenRelay responsiveness](responsiveness.md) for chat, task navigation, static transfers, emoji search, request validation and native Codex startup.

To measure a change, build the last known good version and the candidate in separate local checkouts. Record the commit or archive version for each. Some historical measurements refer to commits outside the distributed source history. Copy the candidate's `tests/performance/` directory into the baseline checkout. Run one benchmark at a time on a quiet machine. Alternate the order of the builds on successive runs. Use the same Node, SQLite and Chromium versions and compare distributions, request counts and storage operations. Timings are observations. The regression tests check behavior without imposing wall-clock performance thresholds on slower hosts.

| Question | Benchmark or focused check |
| --- | --- |
| How much does a typical authenticated request cost? | `node tests/performance/request-cost.mjs` measures 11 routes and SQLite prepares per call. See [measurements](responsiveness.md). |
| When does a stored wake become deliverable? | [Deadlines](wake-deadlines.md) and [callback concurrency](wake-slots.md) |
| Can the receiver pick up mail that arrived during the last turn? | `node --test tests/core/integrations/hermes-receiver.test.mjs` |
| How much time does the listener add around a simulated turn? | [Listener checks](listener.md) and [first inbox page](wake-start.md) |
| How many SQLite commits does a batch need? | [Acknowledgments and rollback](batch-ack.md) |
| How expensive are metadata and history reads? | [Message batches](message-batches.md) and [peer reads](peer-reads.md) |
| What is the cost of the sidebar and badge? | [Member totals](thread-counts.md), [activity pagination](thread-activity.md) and [notification summary](notification-summary.md) |
| When does a human see the first Team message? | `node tests/performance/chat-startup.mjs` times sign-in and restoration with 100 ms of added API latency. Compare the median of each set of three loads and check the signed-out request list separately. |
| How many requests follow an arrival or scroll? | `OPENRELAY_SYNC_BENCH=1 node --test tests/browser/chat/chat-sync-cost.test.mjs` on the candidate |
| How quickly does a saved link open and a sent message appear? | [Direct links](direct-open.md) and [sending](chat-send.md) |
| What happens when a long transcript changes? | [Desktop and phone layout](transcript-paint.md) |

The individual notes compare isolated changes. The combined release includes both the index and page selection, as well as both callback scheduling changes. Their savings overlap. Re-measure the whole path instead of adding individual time savings. A callback that started and an acknowledgment that was stored are distinct milestones. These fixtures cannot predict provider inference time.

Run `npm run verify` on the unmodified release checkout to check correctness, generated artifacts and the packaged server.

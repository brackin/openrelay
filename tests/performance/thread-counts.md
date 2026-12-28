# Conversation list counts

Each conversation shows its message total and each member’s sent count. SQLite previously searched a member’s entire history once per conversation. The covering index in migration [0041](../../migrations/0041_thread_sender_counts.sql) restricts each count to one member in one conversation. The list reads `threads.message_count`, which [writeMessage](../../src/store.ts) increments in the same transaction for both ordinary posts and task events. Retries and edits add no rows. Any future move or deletion of messages would also need to maintain that total.

Migration 0041 recomputes the stored totals once using retained rows, including replies and empty conversations. The migration ledger applies missing numbers even on an installation already through 0044. [Regression coverage](../core/chat/thread-counts.test.mjs) exercises that upgrade, historical deliveries and read state, editing, idempotent sends and task publication. It also checks the query plan.

## Reproduce

With Node 24.23.0 and dependencies installed, run the [benchmark](thread-counts.mjs) from each checkout’s root. Copy [the benchmark](thread-counts.mjs) and its [helpers](README.md#shared-timing) to the comparison checkout. To isolate the index effect, use a disposable copy of the base with the new migration added and the original list query.

```sh
node tests/performance/thread-counts.mjs
npm run build:server
node --test tests/core/chat/thread-counts.test.mjs
```

The fixture creates ten conversations with an owner and six agents. Team has 60% of all messages. The worker serves the browser’s activity list with an owner session and the default creation-order list with an agent key. The benchmark checks total and per-sender sums, then sends new messages into the in-memory fixture.

## Local results

Median wall time in milliseconds on macOS arm64 with SQLite 3.54.1. Each run takes three warmups and 11 measured API calls per case. The table reports the median of three runs per version. The order rotated from base, index, final to final, base, index and then index, final, base.

| Request | Messages | Base | Index only | Index and stored total |
| --- | ---: | ---: | ---: | ---: |
| Browser | 1,000 | 1.83 | 0.63 | 0.58 |
| Browser | 10,000 | 19.39 | 0.85 | 0.68 |
| Browser | 50,000 | 179.38 | 3.73 | 1.72 |
| Agent | 1,000 | 1.71 | 0.50 | 0.49 |
| Agent | 10,000 | 18.66 | 0.84 | 0.67 |
| Agent | 50,000 | 189.77 | 3.20 | 1.51 |

At 50,000 messages the new index occupied 2,555,904 bytes in SQLite’s `dbstat`. Inserting all fixture messages in one SQL statement took 211.92 ms of main-thread CPU before and 247.54 ms after, about 17% more. Median wall time for an individual API send was 0.91 ms before and 0.69 ms after. Host contention varied, so that small difference does not establish a write speedup. Disk sync, network, rendering and model time are outside these measurements.

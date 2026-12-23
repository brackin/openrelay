# Looking up message details in long conversations

Receipts, reactions and topic status resolve at most 50 message IDs per request. SQLite could start with every message in the conversation and scan the JSON ID array once per row. A `CROSS JOIN` keeps that short array first, so each ID uses the unique index on `messages.id`. The routes still authorize the conversation, deduplicate IDs, preserve request order and reject the whole batch for an invalid or cross-conversation ID. Topic status still counts replies for each requested root.

## Reproduce

Use Node 24 with dependencies installed. Run [the same benchmark](message-batches.mjs) from the root of each checkout. For an older revision, copy the benchmark alone into `tests/performance/` first.

```sh
node tests/performance/message-batches.mjs
```

The benchmark creates new in-memory SQLite fixtures with one owner, three agents, and 60% of messages in Team. Half of Team messages are replies. It calls the API through the shared worker with an owner session and checks response order. It includes authentication, SQL, serialization and parsing. Network, disk I/O, rendering and model time are outside the measurement.

## Local measurements

Milliseconds per request on macOS arm64 with Node 24.23.0 and SQLite 3.54.1. Each cell shows the median before and after the change. Each run used five warmups and 21 measured calls per route and size. The table uses the median of three runs per version, alternating the order of each pair.

| Team request | 1,000 messages | 10,000 messages | 50,000 messages |
| --- | ---: | ---: | ---: |
| Receipts for 50 messages | 3.21 → 1.92 | 16.67 → 1.40 | 74.49 → 1.14 |
| Reactions for 50 messages | 2.16 → 0.42 | 15.30 → 0.48 | 89.19 → 0.31 |
| Status of 30 roots | 1.31 → 1.27 | 7.07 → 0.62 | 37.88 → 0.54 |

Other local work made timings variable. At 50,000 messages the three receipt medians ranged from 67.39 to 140.09 ms before and 0.98 to 11.56 ms after. The [regression tests](../core/chat/message-batch-plans.test.mjs) check the actual query plans and API behavior without a wall-clock threshold.

```sh
npm run build:server
node --test tests/core/chat/message-batch-plans.test.mjs
```

# Batch acknowledgments

[POST /inbox/ack](../../src/messages/acknowledgments.ts) now commits the updates for distinct IDs together. A single distinct ID still uses SQLite’s implicit transaction. A storage error rolls back earlier updates in that request. [Tests](../core/chat/acknowledgments.test.mjs) inject an error at message 25, retry all 50 messages and check timestamps, input order, delivery scope and the receiver lease.

## Reproduce

Run the [benchmark](batch-ack.mjs) from each checkout with Node 24 and dependencies installed. For baseline `cc912a5`, copy the benchmark into the same relative path. The fixture creates and removes a private temporary SQLite file. No live messages or network requests are involved.

```sh
node tests/performance/batch-ack.mjs
node --test tests/core/chat/acknowledgments.test.mjs
```

The worker receives 1, 10 or 50 distinct delivered IDs, then the same IDs again. Each pair starts with pending deliveries. The benchmark truncates the write-ahead log (WAL) before each request, counts frames with commit markers afterward, and checks the replay response. It disables automatic checkpoints for measurement and retains the server’s `synchronous=FULL`.

## Local results

Node 24.23.0, SQLite 3.54.1, macOS arm64. Each run uses two warmup pairs and five measured pairs. The table shows median commits / total WAL frames per request. All three runs per version agreed. The baseline ran first in pairs one and three and second in pair two.

| IDs | First ACK before | First ACK after | Replay before | Replay after |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 1 / 3 | 1 / 3 | 1 / 1 | 1 / 1 |
| 10 | 10 / 30 | 1 / 3 | 10 / 10 | 1 / 1 |
| 50 | 50 / 150 | 1 / 3 | 50 / 50 | 1 / 1 |

For 50 IDs, the median of run medians fell from 14.53 to 2.99 ms on first ACK and from 11.55 to 3.08 ms on replay. Host load varied substantially. Frame counts depend on page layout, indexes and data size. Commit counts measure transaction boundaries, and the timings cover only the local worker and disk. Neither predicts cloud disk latency or model response time.

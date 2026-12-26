# Agent activity after automatic settlement

Both [presence and receiving](../../src/delivery/receiving.ts) look up the most recent acknowledgment by each agent. Closing a topic and withdrawing a task offer also fill in `acked_at`. Those rows have `settled=1` and do not establish agent activity. With the index from migration 0015, SQLite walked backward from the newest timestamp and looked up the delivery row to check `settled` for every candidate. An agent with no real acknowledgment could cost a full pass over its history.

[Migration 0066](../../migrations/0066_delivery_ack_activity.sql) replaces that index with `(recipient_id, settled, acked_at)`. SQLite can seek directly to the maximum timestamp for one recipient with `settled=0`. Pending timestamps are null, which `MAX` ignores. The existing `deliveries_pending` index supports pending counts and the oldest pending sequence. The new index still covers [mailbox totals](../../src/agents/mailbox.ts), including automatic settlements.

The [regression tests](../core/agents/agent-presence.test.mjs) apply the migration to prior data, exercise both routes and check their actual query plans. No application query or stored delivery changes.

## Reproduce

Use Node 24 on the same machine in two checkouts, baseline `d7639ac` and the candidate. Copy only [agent-activity.mjs](agent-activity.mjs) to the same path on the baseline. In each checkout run

```sh
npm ci
npm run build:server
node tests/performance/agent-activity.mjs
```

The fixture starts a loopback HTTP server with a temporary on-disk SQLite database and an owner session. Three synthetic agents each receive 100, 5,000 or 50,000 deliveries. It seeds delivery states directly and checks activity timestamps and pending work on every response. The first request per state and route follows `PRAGMA shrink_memory`, which releases unused SQLite cache pages. The OS cache, process and connection can remain warm. Each run records this first request separately and takes the median of 11 requests after three warmups including the first. CPU times cover the main thread, including the local HTTP client.

## Local results

These are medians across five runs per build on macOS arm64, Node 24.23.0 and SQLite 3.54.1. Times are milliseconds, baseline → migration 0066. The large case has 150,000 deliveries in total. With one earlier ACK per agent, the other 49,999 deliveries per agent were settled automatically.

| Deliveries per agent | History | Presence wall | Receiving wall |
| ---: | --- | ---: | ---: |
| 100 | Earlier ACK | 0.981 → 0.705 | 0.659 → 0.671 |
| 5,000 | Earlier ACK | 2.476 → 0.394 | 2.928 → 0.670 |
| 50,000 | Earlier ACK | 34.570 → 0.272 | 40.837 → 0.600 |
| 50,000 | All automatically settled | 34.122 → 0.323 | 33.863 → 0.686 |
| 50,000 | Newer ACK | 0.288 → 0.228 | 0.507 → 0.485 |
| 50,000 | All explicitly acknowledged | 0.319 → 0.385 | 0.617 → 1.034 |
| 50,000 | All pending | 0.295 → 0.334 | 55.917 → 60.642 |

For the large earlier-ACK case, first-request wall times were 32.976 → 0.385 for presence and 35.338 → 0.702 for receiving. Warm CPU times were 34.038 → 0.272 and 37.679 → 0.602 respectively. The gain depends on how many newer settlements the previous plan had to skip. Receiving still counts pending deliveries and checks wake status. Neither operation becomes constant-time for a large backlog.

## Storage and writes

The benchmark times one SQL statement per operation with the normal triggers enabled. These are bulk writes to all 150,000 deliveries. Bytes come from SQLite `dbstat` for the old and replacement ACK indexes alone.

| Operation | Main-thread CPU (ms) | Index bytes after the write |
| --- | ---: | ---: |
| Insert pending | 2,106.7 → 2,410.2 | 7,888,896 → 7,991,296 |
| Acknowledge pending | 273.7 → 351.3 | 11,919,360 → 12,128,256 |
| Automatically settle pending | 348.0 → 301.6 | 11,993,088 → 12,222,464 |

The replacement index grew by about 2% with filled timestamps. Adding a second partial index for real ACKs would duplicate the recipient and timestamp for every explicit acknowledgment. In a separate in-memory trial with 150,000 real ACKs that extra index alone occupied 11,726,848 bytes.

Bulk ACK CPU rose about 28% in this sample. In a separate [batch ACK](batch-ack.mjs) run, a 50-message ACK still wrote one commit and four WAL frames on both builds. The shared machine had variable load. The all-acknowledged receiving medians ranged from 0.578 to 3.507 ms before and 0.550 to 1.450 ms after. Repeat on the target hardware before attributing small differences or projecting write throughput.

Upgrading rebuilds the index once inside the migration transaction. Allow startup time and temporary space for sorting and the WAL. One separate on-disk upgrade from 0065 with 150,000 deliveries took 120 ms and left a 10,839,752-byte WAL after starting with a truncated WAL. No production database was used.

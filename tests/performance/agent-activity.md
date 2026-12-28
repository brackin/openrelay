# Agent activity after automatic settlement

Both [presence and receiving](../../src/delivery/receiving.ts) look up the most recent acknowledgment by each agent. Closing a topic and withdrawing a task offer also fill in `acked_at`. Those rows have `settled=1` and do not establish agent activity. With the index from migration 0015, SQLite walked backward from the newest timestamp and looked up the delivery row to check `settled` for every candidate. An agent with no real acknowledgment could cost a full pass over its history.

[Migration 0066](../../migrations/0066_delivery_ack_activity.sql) replaces that index with `(recipient_id, settled, acked_at)`. SQLite can seek directly to the maximum timestamp for one recipient with `settled=0`. Pending timestamps are null, which `MAX` ignores. The new index still covers [mailbox totals](../../src/agents/mailbox.ts), including automatic settlements.

Pending counts and [agent probes](../../src/agents/identity-routes.ts) need a different lookup. With the new index alone, SQLite 3.54.1 can still search a recipient's entire ACK history for `acked_at IS NULL`. An empty inbox costs the most for a probe because it must rule out every row. Both queries now specify `INDEXED BY deliveries_pending`, the partial index from migration 0001. Keep that index available to these queries in future migrations.

The [regression tests](../core/agents/agent-presence.test.mjs) upgrade an existing database and check actual route plans. Both activity lookups must search by recipient and settlement state. Receiving must search the partial index twice per recipient, once for the count and once for the oldest pending sequence. A probe must search it once. SQLite 3.54.1 reports `INDEX` for that search and 3.55.0 reports `COVERING INDEX`.

## Receiving across wake services

The owner’s receiving page reads total pending deliveries separately from those that requested attention. The native host shares the latter count across its two wake services. An indexed range checks for any sequences beyond the MCP ceiling. Each service loads its own status rows for this page and still checks live grants, revocation and stalled work. If the batch fails, the host falls back to individual observations. A failed observation appears as unavailable.

Run [workspace-reads.mjs](workspace-reads.mjs) to exercise idle directories of three and 199 agents with both transports installed. The [receiving tests](../core/agents/receiving-status.test.mjs) cover configured agents, quiet deliveries, revocation, oversized sequences and failures.

## Reproduce

Compare baseline `d7639ac`, migration alone at `87b147e` and the final change on the same machine and Node 24 binary. Copy [the benchmark](agent-activity.mjs) and its [helpers](README.md#shared-timing) to the comparison checkout. In each checkout run

```sh
npm ci
npm run build:server
node tests/performance/agent-activity.mjs
```

The fixture starts a loopback HTTP server with a temporary on-disk SQLite database. Three synthetic agents each receive 100, 5,000 or 50,000 deliveries. The server keeps idle connections open for up to 60 seconds while synchronous inserts populate the fixture. The benchmark seeds delivery states directly, reads presence and receiving with an owner session and probes the first agent's inbox. It checks activity timestamps and pending work on every response.

The first request per state and route follows `PRAGMA shrink_memory`, which releases unused SQLite cache pages. The OS cache, process and connection can remain warm. Each run records this first request separately and takes the median of 11 requests after three warmups including the first. CPU times cover the main thread, including the local HTTP client. The benchmark reports `sqlite_version()` from the live connection because a dynamically linked Node binary can load a different SQLite version than `process.versions.sqlite` reports.

## Reproducing the CI plan on SQLite 3.54.1

The first complete comparison used the official Node 24.24.0 build on macOS arm64, matching the Node version from the Linux CI job. With 50,000 deliveries per agent, each agent's only explicit ACK preceded 49,999 automatic settlements. The table shows warm medians in milliseconds from that run.

| Route | Baseline | Migration alone | Migration and pending index selection |
| --- | ---: | ---: | ---: |
| Presence | 39.333 | 0.712 | 0.684 |
| Receiving | 42.843 | 7.324 | 0.894 |
| Idle probe | 1.042 | 4.133 | 0.559 |

The probe isolates the regression because it never reads the latest ACK. With migration 0066 alone its plan searched `deliveries_recipient_settled_ack (recipient_id=?)`. Explicitly selecting `deliveries_pending` restores the lookup over just the pending rows. These measurements depend on host load. The tests assert the searches used by the real routes, with no timing threshold.

## Initial comparison on SQLite 3.55.0

These earlier measurements compare the baseline with migration 0066 alone (`87b147e`), before adding probe timings and explicitly selecting the pending index. This SQLite build already chose the pending index. Values are medians across five runs per build on macOS arm64 with Homebrew Node 24.23.0 and SQLite 3.55.0. Times are milliseconds, baseline → migration 0066. The large case has 150,000 deliveries in total. With one earlier ACK per agent, the other 49,999 deliveries per agent were settled automatically.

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

## Storage and writes on SQLite 3.55.0

The benchmark times one SQL statement per operation with the normal triggers enabled. These are bulk writes to all 150,000 deliveries. Bytes come from SQLite `dbstat` for the old and replacement ACK indexes alone.

| Operation | Main-thread CPU (ms) | Index bytes after the write |
| --- | ---: | ---: |
| Insert pending | 2,106.7 → 2,410.2 | 7,888,896 → 7,991,296 |
| Acknowledge pending | 273.7 → 351.3 | 11,919,360 → 12,128,256 |
| Automatically settle pending | 348.0 → 301.6 | 11,993,088 → 12,222,464 |

The replacement index grew by about 2% with filled timestamps. Adding a second partial index for real ACKs would duplicate the recipient and timestamp for every explicit acknowledgment. In a separate in-memory trial with 150,000 real ACKs that extra index alone occupied 11,726,848 bytes.

Bulk ACK CPU rose about 28% in this sample. In a separate [batch ACK](batch-ack.mjs) run, a 50-message ACK still wrote one commit and four WAL frames on both builds. The shared machine had variable load. The all-acknowledged receiving medians ranged from 0.578 to 3.507 ms before and 0.550 to 1.450 ms after. Repeat on the target hardware before attributing small differences or projecting write throughput.

Upgrading rebuilds the index once inside the migration transaction. Allow startup time and temporary space for sorting and the WAL. One separate on-disk upgrade from 0065 with 150,000 deliveries took 120 ms and left a 10,839,752-byte WAL after starting with a truncated WAL. No production database was used.

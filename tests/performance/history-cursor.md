# Descending history by sequence

When a reader scrolls back, `after` is the exclusive upper bound for a descending page. Zero means start at the newest message. Combining those cases in `(?=0 OR seq<?)` left SQLite with only the thread or topic ID as an index constraint. The deeper the cursor, the more recent entries SQLite had to skip.

[Flat history and replies](../../src/store.ts) and [topic lists](../../src/conversations/team.ts) now share three query forms. The first descending page has no sequence bound, later pages bind `seq < ?`, and ascending pages keep `seq > ?`. The existing `messages_thread(thread_id, seq)` and `messages_topic(topic_root_id, seq)` indexes support those ranges. No migration is needed.

The [history tests](../core/chat/thread-history.test.mjs) inspect the outer query plans from authenticated requests. They check the sequence constraint for all three scopes, the exclusive cursor, the extra row used for `has_more`, and retrieval receipts. A topic detail read includes the root in the agent’s retrieval receipts. No delivery is acknowledged.

## Reproduce

Use Node 24 and the [test prerequisites](../../docs/local-testing.md#checks). Run `npm ci` and `npm run build:server` in both the candidate checkout and a clean checkout of `d7639ac`. From the candidate checkout, pass the baseline worker’s local path to the [benchmark](history-cursor.mjs). The two builds must support the same schema. Omit the path to measure the current build alone.

```sh
node tests/performance/history-cursor.mjs ../baseline/dist/server/worker.mjs
node --test tests/core/chat/thread-history.test.mjs
```

The benchmark signs in as the owner and calls the built API in process against migrated in-memory SQLite. The mixed fixture puts four replies under each root and assigns every fifth topic to Projects, leaving 80% of messages in Team. A separate fixture puts all messages in one Team topic to measure a deep reply page. Both include four senders, partial seen state and deliveries. Each request asks for 30 items in descending order. The first page omits `after`. The deep page sets `after=201`. The benchmark checks the exact sequences, next cursor and `has_more` on every response.

## Measurements

These are median milliseconds per request on macOS arm64 with Homebrew Node 24.23.0 and SQLite 3.55.0, from `d7639ac` to this change. The benchmark reads `sqlite_version()` from the fixture connection because this Node build reports 3.54.1 in `process.versions.sqlite`.

Each cell reports the median of three run medians. In each run, the two builds alternate which handles the request first on the same fixture, with three warmups and 35 timed requests per build and case. Times include authentication, database work, serialization and response parsing. CPU time covers the main thread.

| Messages | API path | Newest wall time | Deep wall time | Deep CPU time | Deep speedup |
| ---: | --- | ---: | ---: | ---: | ---: |
| 500 | `/threads/thr_team` | 1.766 → 1.623 | 1.866 → 1.465 | 0.938 → 1.013 | 1.3× |
| 500 | `/team` | 3.213 → 3.238 | 3.632 → 3.808 | 2.168 → 2.100 | 1.0× |
| 500 | `/threads/thr_team/topics` | 3.847 → 4.606 | 2.739 → 3.205 | 2.063 → 2.014 | 0.9× |
| 500 | `/topics/{id}` | 1.441 → 1.519 | 1.176 → 1.266 | 1.030 → 0.970 | 0.9× |
| 200,000 | `/threads/thr_team` | 1.280 → 1.435 | 15.091 → 1.453 | 10.925 → 1.081 | 10.4× |
| 200,000 | `/team` | 2.826 → 2.808 | 15.796 → 2.746 | 11.268 → 2.195 | 5.8× |
| 200,000 | `/threads/thr_team/topics` | 2.804 → 2.868 | 16.259 → 2.612 | 11.400 → 2.024 | 6.2× |
| 200,000 | `/topics/{id}` | 0.916 → 1.079 | 24.936 → 1.450 | 13.977 → 1.048 | 17.2× |

All four deep pages improved at 200,000 messages. The root lists still filter replies and calculate status for each selected root. Sparse roots and long reply chains can add work even with the range lookup.

The first pages and the 500-message cases were mixed. The largest wall-time increase was 0.759 ms for the small conversation’s first root page. Its CPU time rose from 2.029 to 2.093 ms. At 200,000 messages, the newest reply page increased by 0.163 ms wall time and 0.124 ms CPU time. No speedup is assumed for these cases.

Other test suites ran on the same host. In an earlier check with separate processes, the baseline’s first Team page at 500 messages ranged from 0.716 to 16.741 ms across five runs of seven timed calls. Pairing the requests reduces the effect of changing load. These in-memory timings exclude disk I/O, network latency and browser rendering.

### SQLite version check

We repeated the comparison on macOS arm64, alternating the official Node 24.24.0 binary (SQLite 3.54.1) with Homebrew Node 24.23.0 (SQLite 3.55.0). On both versions, the fix added the sequence bound to the query plans for deep descending pages of threads, roots and replies. The table shows median wall time in milliseconds at 200,000 messages across three new paired runs per runtime against `d7639ac`.

| API path | 3.54.1 newest | 3.54.1 deep | 3.55.0 newest | 3.55.0 deep |
| --- | ---: | ---: | ---: | ---: |
| `/threads/thr_team` | 0.757 → 1.071 | 14.159 → 1.433 | 0.411 → 0.420 | 13.631 → 1.263 |
| `/team` | 1.573 → 1.740 | 10.375 → 1.952 | 2.780 → 2.571 | 11.873 → 1.902 |
| `/threads/thr_team/topics` | 1.647 → 1.546 | 8.815 → 1.329 | 1.897 → 2.104 | 11.973 → 2.209 |
| `/topics/{id}` | 0.404 → 0.376 | 9.337 → 0.575 | 0.767 → 0.374 | 15.694 → 1.008 |

First pages and small histories again had mixed results. Across both runtimes at 500 messages, the largest increase was 0.387 ms for the first conversation root page on SQLite 3.54.1.

# Task edits and message replay

Every task write and retry looks for chat messages from that operation, even when a title edit posted nothing. On `d7639ac`, SQLite used only the sender ID to look for an exact key or a matching `substr`. It examined the sender’s entire message history on each call.

[Task publication](../../src/tasks/task-writes.ts) now uses the existing unique index on `(sender_id, idempotency_key)` twice. One search finds the exact operation key. The other starts at the key plus `:` and stops before the key plus `;`. Those characters are adjacent in SQLite’s binary sort order, so this range covers every colon suffix, including a bare colon. Keeping the searches separate excludes keys such as the operation key plus `9`.

The query sorts the matches with the primary message first and the rest in sequence order. The caller still needs access to each conversation. A retry returns the first readable message and signals only pending deliveries that requested a wake. The [regression tests](../core/tasks/task-publication.test.mjs) check both index searches, neighboring keys, sender isolation, ordering, revoked access and delivery filtering.

## Reproduce

With Node 24, install dependencies and build each checkout as described in the [benchmark guide](README.md). Copy [the benchmark](task-publication.mjs) to the same relative path in the baseline checkout. Run the benchmark in both checkouts and the regression tests in the candidate.

```sh
node tests/performance/task-publication.mjs
node --test tests/core/tasks/task-publication.test.mjs
```

Each fixture seeds the indicated number of tasks and Team messages from one sender. The owner edits a private task title, retries a named assignment with one message, then retries a standalone offer with three private messages. The benchmark checks each revision and the replayed message IDs. It times authenticated in-process HTTP requests through JSON decoding with in-memory SQLite. Seeding, network transport, disk writes and external wake delivery are outside the measurements.

## Local results

Homebrew Node 24.23.0 on macOS arm64 loaded SQLite 3.55.0. Its build metadata (`process.versions.sqlite`) reports 3.54.1. The benchmark now queries `SELECT sqlite_version()` on the fixture connection to identify the loaded library.

Each run uses five warmups followed by 21 timed requests per case. The table shows medians of three runs for each percentile in milliseconds. The baseline ran first in pairs one and three and second in pair two.

| Tasks | Sender messages | Request | `d7639ac` p50 / p95 | Indexed p50 / p95 |
| ---: | ---: | --- | ---: | ---: |
| 30 | 30 | Quiet edit | 0.218 / 0.501 | 0.229 / 0.431 |
| 30 | 30 | Assignment replay | 0.138 / 0.330 | 0.128 / 0.402 |
| 30 | 30 | Offer replay | 0.127 / 0.199 | 0.125 / 0.313 |
| 50,000 | 30 | Quiet edit | 0.219 / 0.302 | 0.170 / 0.277 |
| 50,000 | 30 | Assignment replay | 0.103 / 0.248 | 0.106 / 0.362 |
| 50,000 | 30 | Offer replay | 0.168 / 0.380 | 0.112 / 0.205 |
| 50,000 | 100,000 | Quiet edit | 8.819 / 10.093 | 0.199 / 0.430 |
| 50,000 | 100,000 | Assignment replay | 9.028 / 15.188 | 0.100 / 0.127 |
| 50,000 | 100,000 | Offer replay | 8.669 / 10.020 | 0.121 / 0.217 |

With 100,000 prior messages, median requests were 44× faster for edits, 90× for assignment retries and 72× for offer retries. With only 30 messages, results varied in both directions. On the smallest fixture the median edit took 0.011 ms longer and the p95 for both retries increased. Host load varied across runs. The query still sorts matching messages and checks access and deliveries for each, so the cost of an offer still grows with its audience.

## Check with the official Node build

The official Node 24.24.0 binary on macOS arm64 loaded SQLite 3.54.1. Both SQLite versions used the sender alone on `d7639ac` and both sender/key searches on the indexed build. The replay and query plan tests passed on the indexed build with each library.

Repeating the three alternating pairs on Node 24.24.0 with 50,000 tasks and 100,000 prior messages gave these median request times in milliseconds.

| Request | `d7639ac` | Indexed |
| --- | ---: | ---: |
| Quiet edit | 19.074 | 0.345 |
| Assignment replay | 18.907 | 0.335 |
| Offer replay | 19.632 | 0.240 |

Host load varied substantially. At 30 tasks and 30 messages, assignment replay rose from 0.251 to 0.803 ms across separate processes. A follow-up alternated the two builds on each request in one process with separate databases. After 10 warmups per build, the median of three 101-request runs was 0.133 ms on the baseline and 0.123 ms on the indexed build. The small-fixture slowdown did not repeat.

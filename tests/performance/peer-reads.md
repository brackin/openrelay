# Peer retrieval summaries for agent reads

When an agent opens a short topic in a busy conversation, the server previously walked that conversation’s entire message history to find the root and its replies. The query now looks up the root by ID and the replies by `topic_root_id`, checking the conversation in both branches. Both topic and flat history reads group retrievals before looking up names, so each principal is joined once per group.

The highest sequence retrieved and the latest retrieval time are independent maxima across the requested scope. They may describe different messages. The viewer is excluded, inactive principals are filtered before the 20-reader limit, and tied sequences stay in principal ID order. [Regression tests](../core/chat/peer-read-plans.test.mjs) check these boundaries, private access and SQLite’s query plan.

## Reproduce

Install dependencies with Node 24.23.0 and run the [benchmark](peer-reads.mjs) from each revision’s root. Copy [the benchmark](peer-reads.mjs) and its [helpers](README.md#shared-timing) to the comparison checkout.

```sh
node tests/performance/peer-reads.mjs
npm run build:server
node --test tests/core/chat/peer-read-plans.test.mjs tests/core/chat/read-receipts.test.mjs
```

The fixture uses one owner and six agents, with five peers retrieving most messages. An agent requests the newest ten items with compact output. The short topic has a root and three replies. In a separate deep-topic fixture every message after the root is a reply to it. Flat history uses the short-topic fixture. All calls use the in-memory worker and include authentication, storage, serialization and parsing. No network or model execution is timed.

## First reads and repeated reads

Against `eb53fff`, at 50,000 messages, the first compact read of a deep topic took 72.9 → 69.8 ms. The median repeated read took 73.8 → 0.33 ms. The aggregate is reusable only with the same viewer and scope and no intervening writes. Changing conversations or writing a receipt can make the next read expensive again. `first_ms` includes the first request on a seeded database. `wall_ms` is the median after three warmups.

The same fixture adds a new reader with no replies and checks a ten-message catch-up from sequence zero and near the end. The respective medians were 16.8 → 0.29 ms and 8.57 → 0.31 ms. The query merges the root and ordered replies within the limit. Migration 0056 indexes sender and topic for replies only. It adds an index entry per reply. [Catch-up tests](../core/chat/topic-catch-up.test.mjs) check both the query plan and returned sequence.

## Earlier measurements

Median wall time per call in milliseconds on macOS arm64, Node 24.23.0 and SQLite 3.54.1. Each cell shows before → after. Three runs per version alternated the order of each pair. Each run warmed up three times and measured 11 reads per case. The table gives the median of the run medians.

| Agent read | 1,000 messages | 10,000 messages | 50,000 messages |
| --- | ---: | ---: | ---: |
| Short topic | 0.77 → 0.67 | 1.60 → 0.54 | 5.56 → 0.54 |
| Flat history | 2.05 → 1.77 | 19.23 → 12.39 | 100.19 → 83.65 |
| Deep topic | 2.27 → 2.14 | 19.71 → 13.27 | 136.45 → 84.28 |

Host contention caused variation, particularly on long reads. At 50,000 messages, median main-thread CPU time fell from 5.41 to 0.54 ms for the short topic, 91.92 to 79.89 ms for flat history and 120.65 to 80.95 ms for the deep topic. A flat conversation or one huge topic still requires aggregating its retrieval history even when the requested page is small.

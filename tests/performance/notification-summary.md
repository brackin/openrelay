# Notification badge and feed summaries

Every notifications page carries the latest addressed sequence and the human’s unread count across all pages. The query now looks up the latest eligible delivery in descending recipient order, then counts only through that sequence. Looking up seen rows before message senders avoids fetching already-seen messages during the count. The cutoff also keeps a tail of quiet or self-addressed deliveries out of the second scan.

Both parts use the same recipient and eligibility conditions within one SQL statement. Sequences remain SQLite integers until the response casts the latest sequence to text. The [regression tests](../core/delivery/notification-summary.test.mjs) cover zero, values above the JavaScript safe integer range, SQLite’s signed maximum, separate recipients, a disabled sender, older pages, independent ACK and seen state, and the query plan.

## Reproduce

Install dependencies with Node 24.23.0 and run the [benchmark](notification-summary.mjs) from each revision’s root. Copy just the benchmark to the same path in the base checkout.

```sh
node tests/performance/notification-summary.mjs
npm run build:server
node --test tests/core/delivery/notification-summary.test.mjs tests/core/delivery/browser-notifications.test.mjs
```

The fixture uses an owner and three agents in two channels. At the newest end of the history, a self-delivery and a quiet delivery follow a message from an agent who has since been disabled. Badge requests fetch one item. Pages request 20 items, with older pages starting halfway through history. The partially seen workload marks about 94% of messages from other senders seen. The final case makes every recipient delivery quiet. The worker handles browser session requests against in-memory SQLite, excluding disk sync, network and rendering.

## First reads and repeated reads

At 50,000 messages the first empty unread page took 24.6 → 8.35 ms against `eb53fff`. With no intervening writes the median fell from 25.0 to 0.078 ms. The summary can skip the second scan when no unread items remain. The history page still returns seen messages. Each `first_ms` is the first request for that page, which may share a summary with the previous page. The fixture writes before the empty unread case to measure the uncached summary. The median `wall_ms` follows two warmups.

## Earlier results

Median wall time per API request in milliseconds, before → after, on macOS arm64 with SQLite 3.54.1. Each version ran three times in alternating pairs, with two warmups and nine measured requests per case. The table reports the median of the three run medians.

| Request | 1,000 messages | 10,000 messages | 50,000 messages |
| --- | ---: | ---: | ---: |
| Badge, mostly seen | 0.42 → 0.40 | 2.33 → 1.81 | 13.33 → 8.40 |
| Unread page | 0.70 → 0.68 | 2.53 → 2.04 | 13.85 → 8.73 |
| Older page | 0.57 → 0.55 | 2.62 → 2.07 | 14.64 → 9.23 |
| Older unread page | 0.65 → 0.72 | 2.65 → 2.23 | 14.64 → 9.40 |
| Badge, all seen | 0.40 → 0.37 | 2.32 → 1.76 | 14.13 → 8.64 |
| Empty unread page | 0.65 → 0.62 | 4.95 → 5.26 | 29.17 → 27.12 |
| Badge, none seen | 0.49 → 0.49 | 1.79 → 1.84 | 10.15 → 8.08 |
| Badge, all quiet | 0.26 → 0.33 | 0.93 → 1.06 | 4.76 → 4.54 |

With 50,000 messages and most seen, main-thread CPU time for the badge fell from 13.33 to 8.40 ms. Host load varied, especially in the last pair. Small histories and the none-seen and all-quiet cases showed mixed results. All-quiet history still requires one scan to establish that there is no eligible message. An empty unread page can still scan the recipient’s history when fetching the page.

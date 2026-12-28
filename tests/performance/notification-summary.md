# Notification badge and feed summaries

Every notifications page carries the latest addressed sequence and the human’s unread count across all pages. The query now looks up the latest eligible delivery in descending recipient order, then counts only through that sequence. Looking up seen rows before message senders avoids fetching already-seen messages during the count. The cutoff also keeps a tail of quiet or self-addressed deliveries out of the second scan.

Both parts use the same recipient and eligibility conditions within one SQL statement. Sequences remain SQLite integers until the response casts the latest sequence to text. The [regression tests](../core/delivery/notification-summary.test.mjs) cover zero, values above the JavaScript safe integer range, SQLite’s signed maximum, separate recipients, a disabled sender, older pages, independent ACK and seen state, and the query plan.

## Reproduce

Install dependencies with Node 24.23.0 and run the [summary](notification-summary.mjs) and [unread page](notification-pages.mjs) benchmarks from each revision’s root. Copy both scripts and their [helpers](README.md#shared-timing) to the base checkout.

```sh
npm run build:server
node tests/performance/notification-summary.mjs
node tests/performance/notification-pages.mjs
node --test tests/core/delivery/notification-summary.test.mjs tests/core/delivery/browser-notifications.test.mjs
```

Both fixtures use an owner and three agents in two channels. The worker handles browser session requests against in-memory SQLite, excluding disk sync, network and rendering.

## Unread pages after a badge read or a write

With 15 unread items and a page size of 20, asking SQLite for 21 matches used to make it scan all older seen deliveries. The unread query now asks for at most the global unread count, keeping the extra row for `has_more` whenever it could exist. History still requests 21 rows. The [page tests](../core/delivery/browser-notifications.test.mjs) check the bound and the returned cursors.

`notification-pages.mjs` times `GET /api/v1/browser/notifications?limit=20&unread_only=true`. The owner receives three of every four messages. Before each timed request the fixture either reads the badge (`limit=1`) to warm the summary or updates a seen row in place to invalidate it without changing the unread set. The timings exclude that setup. Only the newest addressed messages are unread except in the oldest-message case.

Compare the median wall and main-thread CPU times after three warmups and eleven measured requests per case. The largest savings should appear with 1–20 recent unread messages. With zero unread the page query already stops immediately. With 21 the extra row already ends the search. Recomputing the summary after a write still scans the addressed history. Finding a very old unread item can also require a long scan, as can a `before` page that excludes some of the global unread count.

## First reads and repeated reads

In `notification-summary.mjs`, a self-delivery and a quiet delivery follow a message from an agent who has since been disabled. Badge requests fetch one item. Pages request 20 items, with older pages starting halfway through history. The partially seen workload marks about 94% of messages from other senders seen. The final case makes every recipient delivery quiet.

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

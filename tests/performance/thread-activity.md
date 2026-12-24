# Activity-sorted conversation pages

The sidebar requests the 30 most recently active conversations. SQLite sorts by latest message sequence and thread row ID, including conversations without a message. The previous query could compute each candidate’s participant JSON, sender counts and last message before a later conversation displaced it from the page. This was particularly expensive when creation order and activity order were similar.

[Activity paging](../../src/conversations/thread-list.ts) now applies the cursor, membership filter, ordering and limit to thread row IDs inside one SQL statement. It expands only that page and the single extra row used for `has_more`. The outer sort restores the requested order because SQL `IN` does not preserve it. The inner query still scans and sorts candidate IDs. Creation-order requests follow their existing rowid path. No migration or additional writes are required.

[Regression tests](../core/chat/thread-activity.test.mjs) compare every returned field against the visible creation-order summaries for owners and agents, in both directions through exhaustion. They also check the SQLite query plan for row ID lookups, inaccessible conversations, empty ties, large cursors and unchanged read state.

## Reproduce

Run these commands from each checkout with dependencies installed and Node 24. For a comparison checkout, copy just the [benchmark](thread-activity.mjs) to the same relative path.

```sh
node tests/performance/thread-activity.mjs
node --test tests/core/chat/thread-activity.test.mjs
```

The benchmark uses the in-process API and in-memory SQLite. It creates groups alongside the two shared channels, with five identities and the agent excluded from half the groups. Every seventh group stays empty. The others receive one message each in creation order or a deterministic shuffle. Each case verifies the first page’s membership, ordering, totals and per-sender counts. Three warmups precede seven timed calls per case.

## Results

Median wall time / main-thread CPU time in milliseconds on macOS arm64, Node 24.23.0 and SQLite 3.54.1. Each cell is the median of three run medians. The base is the revision before either change. “Page first” adds only this change. “Indexed counts” uses the separate sender index and stored total. The last column combines both changes. Run order by column was 1–2–3–4, then 4–3–2–1, then 3–4–1–2.

| Groups | Activity | Viewer | Base | Page first | Indexed counts | Indexed counts and page first |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 15 | Chronological | Owner | 1.32 / 1.01 | 1.58 / 1.44 | 0.61 / 0.61 | 0.61 / 0.62 |
| 15 | Chronological | Agent | 0.54 / 0.51 | 1.18 / 1.00 | 0.44 / 0.40 | 0.38 / 0.38 |
| 15 | Shuffled | Owner | 1.03 / 0.95 | 1.67 / 1.63 | 0.45 / 0.45 | 0.46 / 0.47 |
| 15 | Shuffled | Agent | 0.47 / 0.44 | 1.59 / 1.24 | 0.38 / 0.38 | 0.31 / 0.31 |
| 200 | Chronological | Owner | 6.09 / 5.88 | 3.40 / 2.74 | 1.32 / 1.33 | 0.64 / 0.64 |
| 200 | Chronological | Agent | 2.57 / 2.46 | 3.30 / 2.58 | 0.84 / 0.83 | 0.62 / 0.62 |
| 200 | Shuffled | Owner | 4.46 / 3.73 | 2.11 / 1.77 | 0.89 / 0.89 | 0.64 / 0.64 |
| 200 | Shuffled | Agent | 4.30 / 3.21 | 1.85 / 1.63 | 0.90 / 0.89 | 0.66 / 0.67 |
| 1,500 | Chronological | Owner | 252.25 / 225.58 | 12.87 / 10.63 | 6.97 / 6.75 | 0.79 / 0.79 |
| 1,500 | Chronological | Agent | 37.01 / 29.35 | 9.57 / 8.42 | 1.53 / 1.50 | 1.01 / 1.01 |
| 1,500 | Shuffled | Owner | 30.40 / 28.90 | 6.19 / 5.78 | 1.33 / 1.29 | 0.95 / 0.92 |
| 1,500 | Shuffled | Agent | 29.49 / 26.39 | 7.71 / 7.12 | 3.00 / 2.40 | 1.05 / 1.05 |

The largest savings occur when each successive candidate would displace an earlier one. The standalone change had slower medians for the 15-group cases and the agent’s chronological 200-group case. At 15 groups everything already fits on one page, so the extra lookup and sort save no work. Host load also varied. For example, the shuffled 15-group agent baseline spanned 0.37–2.15 ms across runs. With indexed counts, all four 15-group differences were under 0.07 ms, and all 200- and 1,500-group medians improved. These figures exclude network, rendering, persistent disk I/O and model generation.

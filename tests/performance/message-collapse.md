# Folding long messages in chat

Reading `scrollHeight` after inserting a Show more button or replacing its label can force Chromium to lay out the transcript again. On a busy channel that happened once per report, then again when the observer saw the shorter rows.

The observer now measures all connected rows in one delivery before changing any of them. It still reads the full height of a folded message because the visible box is capped at 240 px. It leaves an unchanged toggle alone, releases detached rows and handles a reader's click immediately.

## Reproduce

Use the [browser prerequisites](../../docs/local-testing.md#checks). Copy [message-collapse.mjs](message-collapse.mjs) into the same directory in a clean checkout of `d7639ac`. Run these commands in each checkout, one at a time.

```sh
npm ci
npm run build:server
node --test tests/performance/message-collapse.mjs
```

The fixture serves the built app on loopback with disposable SQLite data. Measurements below used Node 24.23.0 and Playwright Chromium 141.0.7390.37 on macOS arm64 at 1280 × 900. Each report has a heading and 20 Markdown bullets. The short message control uses a single line.

## Paging through 300 reports

In one unthrottled pass, open Team and load earlier messages in groups of 30. The table sums message observer callbacks for each selected page, including the follow-up after folding. It excludes the rest of the load. Sub-millisecond measurements are near the timer's resolution.

| Reports now loaded | Before | Batched |
| ---: | ---: | ---: |
| 30 | 48.8 ms | 0.4 ms |
| 150 | 213.4 ms | 0.3 ms |
| 300 | 443.8 ms | 0.2 ms |

## Reconnecting after 150 arrivals

Take the browser offline after one short message, send 150 more from the fixture and restore connectivity. Each API fetch during recovery holds its response for an extra 100 ms. The event stream and server still run normally. The 4× CPU slowdown approximates a slower device. It leaves the server and network speed unchanged.

The table gives medians of three fresh runs per condition. Recovery starts immediately before reconnecting and ends two animation frame callbacks after all reports are folded or all short rows are present. That allows a paint opportunity and includes the delayed requests. The observer column sums time inside message callbacks. Chromium's layout count and duration span the whole recovery. These measurements overlap and cannot be added together.

| Messages | CPU slowdown | Build | Layouts | Layout (ms) | Observer (ms) | Recovery (ms) |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| Reports | 1× | Before | 306 | 618.3 | 1,217.0 | 2,009.5 |
| Reports | 1× | Batched | 4 | 82.5 | 1.6 | 817.7 |
| Reports | 4× | Before | 304 | 2,779.0 | 5,873.2 | 7,118.6 |
| Reports | 4× | Batched | 4 | 358.8 | 7.7 | 1,370.5 |
| Short | 1× | Before | 3 | 26.0 | 0.2 | 705.9 |
| Short | 1× | Batched | 3 | 22.9 | 0.3 | 700.7 |
| Short | 4× | Before | 3 | 95.4 | 1.0 | 889.3 |
| Short | 4× | Batched | 3 | 96.6 | 0.9 | 901.4 |

At 4×, recovery for the reports took about one fifth as long. The short rows already needed just three layouts. Their median recovery rose by 12 ms at 4×, with overlapping ranges of 873–918 ms before and 898–931 ms after. These small samples on a shared machine cannot resolve a change that small. The results depend on message length, how many rows arrive together and device speed.

The [browser tests](../browser/messages/message-collapse.test.mjs) check read order, skipped writes, detached rows, rewrapping and keyboard interaction without timing thresholds.

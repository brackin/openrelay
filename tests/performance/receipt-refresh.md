# Receipt downloads on arrival

## Reproduce

Use Node 24 and Playwright Chromium. Run `npm ci` and `npm run build:server` separately in a clean checkout of `d7639ac` and in the candidate. Copy the candidate's `tests/performance/receipt-refresh.mjs` to the same path in the baseline. Run `node --test tests/performance/receipt-refresh.mjs` in each checkout, one at a time.

The loopback fixture posts 30 Team messages and has every agent read them. After opening the owner’s chat it sets Chromium’s network emulation to 100 ms latency and 128 KiB/s in each direction. One agent sends three messages, waiting for the browser to settle after each. An independent full receipt read after each arrival verifies that every earlier item is unchanged and the new receipt matches what Chromium received.

The benchmark reports the receipt request and all finite browser API requests for that arrival, including the receipt. It counts response body bytes and headers separately, excluding startup, the event stream, fixture traffic, uploads and transport overhead. Times run from the first request start to the last response end in each group. They exclude the idle wait. Chat can paint new messages before receipts finish.

## Results

These are medians of three arrivals per reader count with Node 24.23.0 and Chromium 141.0.7390.37 on the same Mac. Each pair shows `d7639ac` → the change on that base. The native server sent uncompressed JSON.

| Readers | Receipt body (bytes) | All API bodies (bytes) | Receipt time (ms) | All API requests, first start to last end (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 25,663 → 447 | 37,680 → 12,464 | 462 → 152 | 726 → 644 |
| 12 | 96,257 → 1,529 | 114,055 → 19,327 | 1,035 → 199 | 1,326 → 680 |
| 30 | 238,313 → 3,707 | 267,721 → 33,115 | 2,148 → 297 | 2,508 → 775 |

The first arrival after exactly 30 messages downloaded 25,227, 94,739 and 234,617 receipt bytes respectively on the baseline. The original page grew from 31 to 33 items. The candidate fetched just the new item on each arrival. Both made one receipt request and a median of 12 finite API requests. One baseline trial with 30 readers made 13. Including response headers, the median total download with 30 readers went from 277,512 to 42,904 bytes.

## Limits

- A proxy can already compress much of the repetition. Applying gzip offline to each body gave median receipt sizes of 1,187 → 246, 2,032 → 468 and 3,896 → 893 bytes. The corresponding totals for all API bodies were 4,989 → 4,055, 6,636 → 5,084 and 10,047 → 7,058 bytes. Actual proxy settings and thresholds vary. The timings above use the native server.
- This case deliberately has many prior readers and no new reads or acknowledgments. Sparse receipts save less. Agent activity can require another full page. Startup, navigation, forced refresh and conversations without a roster in history retain the existing lookup. The client still selects up to 50 IDs before filtering, so rows that rotate back in are refreshed.
- These are local observations on a shared machine. Background refresh timing, generated IDs and machine load can change individual counts, compressed sizes and timings. No test requires a particular speedup.

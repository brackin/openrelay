# Reopening a long conversation

A conversation used to keep every loaded row when you left it. Reopening attached the whole history and forced layout to scroll to the end, even though the first response would immediately narrow the list to the newest page. The preview now keeps that page of saved messages and its day dividers. Reading older history still extends the active transcript.

## Reproduce

Follow the [benchmark setup](README.md) in both checkouts. Copy `transcript-preview.mjs` to the same location on the baseline. Run the following commands from each repository root with Node 24 and the same Playwright Chromium.

```sh
npm run build:server
node --test tests/performance/transcript-preview.mjs
```

Each case starts with a fresh local database and browser context. It loads every page of a DM with 30, 300 or 900 messages, then switches to the same one-message Team view. The 30-message case fits on one page. The fixture checks the active row count, waits for ordinary requests to settle and asks Chromium to collect garbage twice.

- `nodes` and `jsEventListeners` count the whole page, including detached DOM. `usedSize` and `embedderHeapUsedSize` are the JavaScript and embedder heap measurements in bytes from Chromium's `Runtime.getHeapUsage`. These counters do not measure process memory.
- The fixture holds the DM response and applies 4× CPU throttling for the reopen. `blockedMs` times the synchronous sidebar button click in the page. `cpuMs` measures the renderer thread's `ThreadTime` delta across the browser evaluation, including automation overhead and other work before the second sample. Neither value measures end-to-end loading time.
- `previewRows` counts saved messages while the response is held. The fixture checks that the preview is inert, includes the latest message and yields to 30 live messages on release.

Repeat each case and compare medians. The [browser regression tests](../browser/chat/transcript-preview.test.mjs) check the first sender and day divider, a pending retry, scroll position, earlier pages and recovery from a failed reopen. They have no performance thresholds.

## Local comparison

Medians of three runs per build on macOS arm64, Node 24.23.0 and Chromium 141.0.7390.37. The baseline was `d7639ac`. Each pair used the same fixture, reversing the build order for the second pair. Heap values use decimal MB.

| DM messages loaded | Build | Preview messages | DOM nodes | Listeners | JS heap | Embedder heap | Click blocked | Renderer CPU |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | Baseline | 30 | 2,812 | 656 | 3.27 | 3.34 | 34.7 ms | 111.6 ms |
| 30 | Updated | 30 | 2,828 | 656 | 3.32 | 3.51 | 37.9 ms | 99.9 ms |
| 300 | Baseline | 300 | 17,126 | 4,719 | 4.80 | 12.94 | 221.2 ms | 321.3 ms |
| 300 | Updated | 30 | 2,832 | 669 | 4.09 | 3.93 | 46.9 ms | 127.9 ms |
| 900 | Baseline | 900 | 48,942 | 13,719 | 6.66 | 34.80 | 699.2 ms | 834.4 ms |
| 900 | Updated | 30 | 2,825 | 669 | 4.36 | 5.42 | 47.0 ms | 123.5 ms |

In the 900-message case the click blocked for 594.7–744.4 ms before and 43.9–52.4 ms after. The 30-message ranges overlapped (33.8–45.6 ms and 31.9–41.8 ms). Timing samples ran one at a time on a shared host, so small differences are inconclusive. The row limit bounds the preview only. Message size, metadata and other browser state still affect retained memory.

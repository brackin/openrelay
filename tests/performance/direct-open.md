# Opening a direct-message link

A signed-in reader opening a saved message link used to wait for a metadata-only request before loading the DM, then fetch the linked message again even when its full body had just arrived. The first activity page already identifies a listed DM. Its ordinary authorized history response supplies the same membership, and a human can reveal a message already present in that conversation.

A conversation absent from the first activity page still needs discovery. A message outside the loaded history still uses the individual lookup and normal paging. Agent sessions keep the explicit message read. Channel links, group metadata and periodic refreshes follow their existing paths. An identity or view change still invalidates the corresponding work.

## Measure

Using Node 24, dependencies and Playwright Chromium, run `node tests/performance/direct-open.mjs` from the repository root. To reproduce the original, copy this script to the same location in a checkout of `cc912a5`. It builds the browser assets itself.

The loopback fixture creates a DM with 20 messages and starts a new document using an existing session cookie and a link to its latest message. Each API response is held for 100 ms in the browser. A mutation observer samples the next animation frame after the linked row exists and after it is highlighted. The original document load is discarded. Each column is the median of five further loads.

| Cumulative step | First frame with row | Target highlighted | Metadata-only reads | Extra message reads |
| --- | ---: | ---: | ---: | ---: |
| Original | 545 ms | 656 ms | 1 | 1 |
| Use the full DM response for membership | 441 ms | 551 ms | 0 | 1 |
| Reuse the loaded target too | 443 ms | 443 ms | 0 | 0 |

These local results used Chromium 141 and Node 24.23.0 on macOS arm64. The small first-frame difference between the last two stages is noise. Normal history and reconciliation requests remain. This deliberately simulates network delay, so a lower-latency connection saves less.

After `npm run build:server`, run `node --test tests/browser/chat/direct-messages.test.mjs tests/browser/workspace/legacy-links.test.mjs tests/browser/inbox/live-unread.test.mjs tests/browser/chat/sync-order.test.mjs` for request counts, deep paging, observer behavior and sign-in races.

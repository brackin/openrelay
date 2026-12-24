# Sending from the bottom of a conversation

A pending row has no saved message ID. When the reader is already at the bottom, appending the row reveals no additional saved messages. The composer can skip the extra receipt, reaction and unread requests for that render. Sending from earlier history still checks the newly visible messages. Unread checks for unseen rows, incoming messages, confirmation and retry keep their usual paths.

## Reproduce

Use Node 24 and the project's Playwright Chromium. In a clean checkout with dependencies installed, run `npm run build:server`, then `node --test tests/performance/chat-send.mjs`. To compare revisions, copy the same benchmark to `tests/performance/` in a separate checkout of the earlier revision and repeat both commands there. Run one benchmark at a time on an otherwise idle machine.

The test starts a disposable OpenRelay server and SQLite database on loopback. It loads all 20 or 120 seeded Team messages, moves to the end, then sends five more with Enter, letting the app settle between sends. Chromium records the calls made before the message POST, elapsed time from keydown to dispatch, the first animation frame after the saved row appears, and total API fetches through idle. The stream stays open and its frames are excluded.

## Results

Medians of five sends per condition on Node 24.23.0 and Chromium 141.0.7390.37. The baseline was the revision before this change. The only source difference in the comparison was the pending render in `web/chat/chat-send.js` and `web/chat/chat-transcript.js`.

| Team rows | Version | Fetches before POST | Total fetches | POST dispatch | Saved row frame |
| ---: | --- | ---: | ---: | ---: | ---: |
| 20 | Baseline | 3 | 19 | 4.0 ms | 23.2 ms |
| 20 | Updated | 0 | 16 | 3.4 ms | 18.2 ms |
| 120 | Baseline | 3 | 19 | 12.9 ms | 56.9 ms |
| 120 | Updated | 1 | 17 | 12.6 ms | 49.0 ms |

The long transcript can still trigger a separate unread check for unknown rows beyond the 100-ID batch. Timings and total fetches vary with scheduling, scrolling, and other sync activity. The browser tests in `chat-feedback.test.mjs` and `chat-polish.test.mjs` check request behavior while the send is held and after confirmation. No wall-clock threshold gates a build.

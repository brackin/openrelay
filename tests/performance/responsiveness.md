# OpenRelay responsiveness

These are observations from an isolated Mac with Node 24.23.0 and Chromium 141.0.7390.37. The baseline is the clean preview 2 checkout at `9e27321`. Each row compares the baseline with the corresponding local change in preview 3. Use the [benchmark setup](README.md) and copy the new benchmark files into the baseline before comparing. Run each command from its checkout after building.

| Work measured | Before | After | Reproduce |
| --- | ---: | ---: | --- |
| First visible frame after a local Team send, median of 5 | 79 ms | 43 ms | `OPENRELAY_SYNC_BENCH=1 node --test tests/browser/chat/chat-sync-cost.test.mjs` |
| Enter to POST dispatch with 120 messages, median of 5 | 8.8 ms | 0.3 ms | `node --test tests/performance/chat-send.mjs` |
| Enter to first confirmed frame, same run | 33.9 ms | 27.4 ms | Same command |
| Five selections among 30 tasks, list rows inserted | 300 | 0 | `node --test tests/performance/task-detail.mjs` |
| Task list and detail requests during those selections | 10 | 5 | Same command |
| Main page JS and CSS, response body bytes over native HTTP with gzip accepted | 697,688 | 138,213 | `node tests/performance/static-transfer.mjs` |
| Emoji lookup time for 140 searches, median of 5 batches | 77.3 ms | 13.4 ms | `node tests/performance/emoji-search.mjs` |
| Preparing 10,000 validated requests, median of 9 warm runs | 15.64 ms | 5.28 ms | `node tests/performance/hot-paths.mjs` |
| Codex preflight with two 25 ms reads, median of 9 warm runs | 55.15 ms | 27.65 ms | Same command |

The native server returned the full file previously. With a proxy that already gzips responses, compare gzip sizes instead (156,136 to 138,213 bytes). The transfer check decodes every response and compares it with its source. It excludes HTML, fonts, avatars and API traffic.

After an idle period, live delivery batches for 8 ms on the server and 8 ms in the browser. Server changes within 128 ms of one another use a 64 ms follow-up window. Further changes do not extend that deadline. The arrival fixture recorded 15 API calls per sample in both runs. For back-to-back messages and bursts with a 10 ms pause between sends, run `node --test tests/performance/chat-burst.mjs`. The fixture checks that each row appears once and records API calls separately from elapsed time. A signed-out visit to chat checks initialization once on the sign-in page. Run `node tests/performance/chat-startup.mjs` to inspect that request sequence.

Local timings vary with load. Task tests check stale responses, retained rows and revision retries. Emoji searches count the same 58,340 matches. Request preparation excludes transport and storage. The synthetic Codex peer measures the time before starting a turn. It never contacts a provider, runs a model or sends a real agent a message.

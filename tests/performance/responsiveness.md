# OpenRelay responsiveness

## Local Codex startup

On macOS arm64 with Node 24.23.0, I compared `ed4dc57` with the 0.2.0 listener that starts skill discovery while opening or resuming the session. Run `node tests/performance/hot-paths.mjs` with the same benchmark file on both builds. Three alternating runs gave the following medians of nine-turn medians.

| Fixture | Before | With concurrent discovery |
| --- | ---: | ---: |
| New conversation, 25 ms session start, 5 ms history, 40 ms skill discovery | 90.5 ms | 53.0 ms |
| Existing conversation, two 25 ms reads | 36.4 ms | 37.9 ms |

The fixture measures preparation before the model starts. The new conversation saves a serial wait. The warm path already ran both reads together. Recovery still checks for a finished turn before accepting a new one, even when discovery fails. Model generation and network timing vary separately.

## API and page delivery

Measured against `eb53fff` on macOS arm64 with Node 24.23.0 and SQLite 3.54.1. Use [the same benchmark files on both builds](README.md). `node tests/performance/request-cost.mjs` seeds 30 messages, warms each route ten times and reports the median of eleven batches of 25 in-memory requests. Each batch includes authentication, queries and JSON parsing. It excludes network and provider latency.

| Request | Before (ms) | After (ms) | SQLite prepares per call |
| --- | ---: | ---: | ---: |
| Identity | 0.170 | 0.099 | 6 → 0 |
| Channels | 0.190 | 0.109 | 10 → 0 |
| People | 0.106 | 0.066 | 6 → 0 |
| Agent Inbox with context | 0.429 | 0.316 | 14 → 2 |
| Browser changes | 0.148 | 0.073 | 4 → 0 |
| Agent receiving | 0.164 | 0.076 | 7 → 0 |
| Tasks | 0.122 | 0.076 | 3 → 0 |
| Inbox badge | 0.191 | 0.088 | 4 → 0 |
| Team | 0.548 | 0.359 | 11 → 1 |
| Compact topic | 0.395 | 0.250 | 16 → 1 |
| Activity list | 0.167 | 0.107 | 6 → 0 |

Zero prepares means the connection reused compiled statements. The queries still run. [Peer retrievals](peer-reads.md) and [notification counts](notification-summary.md) report first and repeated reads separately.

`node tests/performance/static-transfer.mjs` compares decoded files with the originals. Chat went from 10 JavaScript and CSS requests to 3. The original server sent 133,761 bytes with gzip. The new server sent 129,292 with gzip and 108,880 with Brotli. HTML, the Inter font, avatars and API traffic are separate. Precompression trades larger release archives for smaller downloads without request-time encoding.

## Earlier measurements

These are observations from an isolated Mac with Node 24.23.0 and Chromium 141.0.7390.37. The baseline is preview 2. Each row compares the baseline with the corresponding local change in preview 3. Use the [benchmark setup](README.md) and copy the new benchmark files into the baseline before comparing. Run each command from its checkout after building.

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

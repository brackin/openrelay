# Workspace reads after a reply

Use Node 24 and two clean checkouts. Copy [the benchmark](history-reads.mjs) and its [helpers](README.md#shared-timing) to the comparison checkout. Run `npm ci` and `npm run build:server` in each checkout, then alternate runs of `node tests/performance/history-reads.mjs`. Run one benchmark at a time.

The fixture has 50,000 messages across Team and Projects, including 39,840 replies under one older Team root. The owner has seen all but 15 incoming messages. One agent can see the final two of 50,000 tasks and another can see every task. Each round starts by sending a new addressed reply through the API. It then reads the human's unread summary, badge and topic, followed by the Team page, mailbox and task lists. A second scenario removes the seen record on the very first message. The script checks the counts and visible tasks, discards three warmups and reports the median of eleven rounds.

## Local measurements

Median of three run medians in milliseconds, on macOS arm64 with Node 24.23.0 and SQLite 3.55.0. The baseline is `7c75e2e`. Both builds use the same fixture and authenticated worker. The in-memory database excludes durable storage, network, rendering and model time.

| API request | Baseline | With migration 0069 and query changes |
| --- | ---: | ---: |
| Tasks, two accessible | 15.366 | 0.144 |
| Tasks, all accessible | 0.305 | 0.282 |
| Unread conversations | 6.110 | 0.078 |
| Notification badge | 8.666 | 0.145 |
| Status of long topic | 26.174 | 0.617 |
| Latest 20 Team topics | 5.698 | 0.396 |
| Agent mailbox | 1.892 | 0.624 |
| Send a reply | 0.608 | 0.481 |
| Unread with oldest message unseen | 6.130 | 6.069 |
| Badge with oldest message unseen | 8.664 | 8.613 |
| Topic with oldest message unseen | 26.075 | 11.976 |

## What affects the result

- A complete unread summary proves that earlier messages are self-sent or seen by this viewer. Subsequent reads can seek to that boundary. A cold connection, a change of viewer or a very old unread message can still require a full scan. A badge or topic request only benefits once a summary has run. The bound never marks anything read.
- The notification count still checks addressed deliveries. Topic participants stop at three unique repliers. Counting replies still visits the topic index, and fewer than three senders may require reading every reply.
- A partial index skips replies on root pages. A second index looks up tasks by requester. The candidate lookup stops at 129 entries, including duplicates, then uses ordinary pagination when there are too many. Access is checked again on every result.
- Both indexes require space and add maintenance to writes. On a separate file with 50,000 roots, 50,000 deliveries and 50,000 tasks, migration 0069 took 70 ms and grew the database by 1.55 MiB. This is one local upgrade with short synthetic IDs.

## Topic status and seen replies

Run `python3 scripts/benchmark.py tests/performance/topic-refresh.mjs` with the [shared timing helper](README.md#shared-timing). Two agents alternate replies. After a complete human unread summary, the owner refreshes topic status and opens the topic. Each timed opening follows one new reply and a fresh summary. The fixture checks the participant order, counts and saved seen state.

On Node 24.23.0 with SQLite 3.55.0, these are main-thread CPU medians in milliseconds for eleven authenticated in-memory requests after three warmups. Each build ran once on a shared machine. Disk, network and rendering costs are excluded.

| Request | Earlier replies | `7a1a265` | With range and sender lookups |
| --- | ---: | ---: | ---: |
| Topic status | 8 | 0.536 | 0.514 |
| Opened-topic seen update | 8 | 0.489 | 0.524 |
| Topic status | 50,000 | 13.476 | 2.307 |
| Opened-topic seen update | 50,000 | 33.962 | 0.235 |

For up to 128 replies the participant query stops at the third distinct sender. Longer topics use the existing sender and topic index to find each principal’s first reply, including former members. Counting replies still visits the topic index. An opened-topic seen update now starts at the same proven lower bound as the unread summary. An old unread gap, a different viewer or a cold connection can still require visiting earlier replies.

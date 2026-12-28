# Native reply latency

After following the [build instructions](README.md), run this from the repository root.

```sh
python3 scripts/benchmark.py tests/performance/reply-latency.mjs
```

[The benchmark](reply-latency.mjs) starts a loopback server and a real native `listen watch` with a disposable Hermes ACP process. The process returns a fixed answer immediately. In the SSE case the server returns 404 for `POST /api/v1/receiver/next` to exercise the listener's fallback. In the waiting case the server handles that request normally. Both use the same build.

Each case sends 12 DMs in the same conversation. It checks that one process and one session handled all 12 prompts in order, with exactly one linked reply and an explicit acknowledgment per input. The two endpoints for each measurement are the outgoing ACP `session/prompt` request and the post-commit notification for the reply.

- **First turn** starts at the first DM's post-commit notification, with the listener ready. This single observation includes starting the local ACP process and session.
- **Warm** takes the median of five more DMs sent individually to an idle listener. The clock starts at each DM's post-commit notification. The request count includes listener HTTP requests started between the input and prompt, excluding a stream or waiting request already open. The round-trip count includes only those requests that also returned before the prompt. A concurrent pickup for a later message can start while preparing the current prompt.
- **Burst** sends six DMs back to back. Each follow-up must have arrived before the preceding reply. The median of five gaps starts the clock at the preceding reply's post-commit notification. This isolates the time to move on to work already queued.

The 80 ms case adds 40 ms on each HTTP leg for the listener, including the return trip for each SSE frame. The figures exclude real model latency, remote service load and time to render the reply in a client.

## Results

These are the medians of three consecutive runs on macOS arm64 with Node 24.23.0 and SQLite 3.55.0, rounded to 0.1 ms. Each cell gives **time to prompt / time to saved reply**. All 144 inputs passed the reply and acknowledgment checks.

| Added RTT | Transport | First turn (ms) | Warm (ms) | Burst gap (ms) |
| --- | --- | ---: | ---: | ---: |
| 0 ms | SSE | 139.5 / 149.4 | 66.8 / 81.3 | 40.7 / 51.6 |
| 0 ms | Waiting | 129.0 / 139.7 | 40.1 / 54.2 | 47.1 / 60.5 |
| 80 ms | SSE | 708.1 / 758.9 | 622.1 / 682.4 | 441.7 / 496.7 |
| 80 ms | Waiting | 182.5 / 235.1 | 80.7 / 140.9 | 86.8 / 146.3 |

With 80 ms added RTT, the warm listener saved a reply in 141 ms instead of 682 ms. At both RTTs, SSE started and completed six HTTP requests before the warm prompt. The waiting listener started one request for the next turn and completed zero additional round trips before prompting. On loopback, the waiting listener saved isolated replies sooner but took 8.9 ms longer between replies to queued messages.

## Broadcast pickups

Run `python3 scripts/benchmark.py --test tests/performance/receiver-broadcast.mjs` to measure a post addressed to 1, 8 or 31 agents already waiting on `/receiver/next`. The [fixture](receiver-broadcast.mjs) uses loopback HTTP and a temporary SQLite file. It checks every pickup against the committed message before clearing that round's deliveries.

The clock runs from the post-commit hint to Node’s HTTP `finish` event on the sender, first pickup and last pickup responses. This excludes upload, the initial message write, client processing and inference. Each cell gives the median of three run medians in milliseconds, with one warmup and five samples per run. Runs alternated on a shared machine with Node 24.23.0 and SQLite 3.55.0. Both cases used the same worker, with either the `7a1a265` hub or the batched hub.

| Waiting recipients | Hub | Sender | First pickup | Last pickup |
| ---: | --- | ---: | ---: | ---: |
| 1 | Original | 1.21 | 1.22 | 1.22 |
| 1 | Batched | 1.90 | 1.92 | 1.92 |
| 8 | Original | 8.72 | 8.73 | 8.77 |
| 8 | Batched | 1.58 | 1.58 | 11.01 |
| 31 | Original | 45.79 | 45.80 | 47.82 |
| 31 | Batched | 1.87 | 1.87 | 47.96 |

The first waiting recipient still wakes immediately. Other waits resume in groups of up to four so the server can finish earlier responses between synchronous claim transactions. The last pickup still pays for the whole group. The single-recipient case was 0.7 ms slower in this sample and takes no additional event-loop turn. Absolute times vary with disk and machine load. The [receiver tests](../core/server/receiver-wait.test.mjs) check ordering, cancellation, revocation and shutdown without timing thresholds.

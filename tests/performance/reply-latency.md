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

These are the medians of three consecutive runs on macOS arm64 with Node 24.23.0 and SQLite 3.55.0, rounded to milliseconds. Each cell gives **time to prompt / time to saved reply**. All 144 inputs passed the reply and acknowledgment checks.

| Added RTT | Transport | First turn (ms) | Warm (ms) | Burst gap (ms) |
| --- | --- | ---: | ---: | ---: |
| 0 ms | SSE | 164 / 175 | 63 / 73 | 40 / 50 |
| 0 ms | Waiting | 147 / 158 | 37 / 52 | 49 / 64 |
| 80 ms | SSE | 740 / 791 | 609 / 662 | 430 / 486 |
| 80 ms | Waiting | 202 / 257 | 76 / 130 | 86 / 145 |

With 80 ms added RTT, the warm listener saved a reply in 130 ms instead of 662 ms. At both RTTs, SSE started and completed six HTTP requests before the warm prompt. The waiting listener started one request for the next turn and completed zero additional round trips before prompting. On loopback, the waiting listener saved isolated replies sooner but took 14 ms longer between replies to queued messages.

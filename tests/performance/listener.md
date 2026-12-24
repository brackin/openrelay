# Listener latency

Run `npm run build:server` with Node 24 in each checkout. Run the harness from the checkout containing the benchmark. Pass any built checkouts to compare in the same run.

```sh
NODE_USE_ENV_PROXY=0 node tests/performance/listener.mjs
NODE_USE_ENV_PROXY=0 node tests/performance/listener.mjs /path/to/baseline /path/to/candidate
```

The benchmark uses a disposable profile, a loopback OpenRelay fixture with a 25 ms delay per API request and a fake Hermes gateway with an 80 ms turn. The real listener invokes the Hermes adapter. The fixture reports completion and settled receipts. It sends no messages and runs no model. Cold samples start a fresh packaged CLI through the receiver's `runListener`. Warm samples call `automation` from a running process. The gateway stays up in both cases.

Each combination runs once to warm up and five more times for the medians. The harness rotates checkout order and runs samples serially. `beforeTurn` ends when the gateway receives the prompt, `model` runs through the simulated completion event and `afterReply` covers status, receipt checks, the final probe and local bookkeeping. Total time spans all three stages. Individual medians need not sum to the total median. The child counter adds one small local append per Node process.

## One conversation per burst

With the same 20 messages in one conversation, the listener uses one receipt request. Including the probes and inbox page, the fixture made 4 OpenRelay calls instead of 23. Against `eb53fff` on Node 24.23.0, cold median time fell from 522 to 391 ms and warm median time from 438 to 317 ms. The savings occur **after** the simulated reply, when verifying delivery before taking the next turn. A single message still took four requests and had no consistent speedup.

The combined request checks the exact ID list and each recipient. A partial or reordered response fails without advancing the saved wake. Mixed conversations and old saved wakes use the individual checks below.

## Earlier results

Measured in milliseconds with Node 24.23.0 on macOS arm64. Each cell compares the revision before this change, in-process probes alone, then probes with bounded receipt checks. The gateway stage took 84–88 ms across these trials. Timings include local filesystem and process costs and vary with host load.

| Mode | Pending | Before turn | After simulated reply | Total |
| --- | ---: | ---: | ---: | ---: |
| Cold | 1 | 327.7 → 249.2 → 238.5 | 228.4 → 119.4 → 122.0 | 639.3 → 453.2 → 452.1 |
| Warm | 1 | 255.6 → 142.7 → 143.0 | 211.5 → 116.9 → 110.7 | 551.8 → 342.5 → 338.1 |
| Cold | 20 | 380.3 → 223.9 → 241.0 | 747.2 → 647.7 → 238.3 | 1,217.0 → 956.9 → 572.9 |
| Warm | 20 | 248.2 → 152.0 → 172.5 | 740.4 → 644.1 → 237.0 | 1,068.3 → 884.3 → 501.2 |

The first probe runs before the model. In this independent runner, receipt verification starts after the model finishes and affects when the listener is available for another turn. Real provider latency and the time a model spends using tools are outside this measurement.

Each successful run still makes three gateway requests and 4 or 23 OpenRelay requests for 1 or 20 pending items. In-process mailbox probes save two CLI launches per independent run. The cold path starts two child processes instead of four, and the warm path starts one instead of three. Current listeners require the probe route and leave manual summaries to `openrelay summary --once`.

The individual path verifies at most four receipts concurrently. Twenty checks take five batches. A failed batch waits for all in-flight reads, reports the first error in input order and leaves receipt progress uncommitted. Up to three other reads can already be in flight when one fails. Receipt checks never acknowledge messages.


## Idle checks

An idle check makes one attention probe, updates status and keeps the saved cursor if membership is unchanged. The scheduled outbox reads an atomic snapshot and acquires its own lock only when work is due. Before sending, it rereads and validates the queue under that lock.

On Node 24.23.0 on macOS arm64, 100 alternating local checks per build against an empty loopback inbox after 10 warmups took 25.3 ms median at `c58a95d` and 13.6 ms with these changes. The 95th percentile fell from 28.8 to 16.8 ms. Both made one request per check. The active harness above showed smaller changes, 6–12 ms across its four simulated cases. These timings exclude real inference and network latency.

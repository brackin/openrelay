# Hosted wake costs

Run [hosted-wake.mjs](hosted-wake.mjs) through the [benchmark launcher](README.md) in separate built checkouts. Copy the script to the baseline when comparing against `8aa0593`. Both versions use the same MCP methods with the same arguments. Expected turn-budget warnings go to stderr. Keep those separate from the JSON measurements.

```sh
python3 scripts/benchmark.py tests/performance/hosted-wake.mjs 2>test-results/hosted-wake-warnings.log
```

This measures authenticated MCP requests against the bundled worker with in-memory SQLite. A real network, callback host, model, and browser are outside the measurement. Each row gives the two median wall times in milliseconds per build. Each run has three warmups and eleven measured requests. Run order was baseline, candidate, candidate, baseline on macOS arm64 with Node 24.23.0 and SQLite 3.55.0 from the fixture connection.

| Operation | Baseline 8aa0593 (ms) | Candidate (ms) |
| --- | ---: | ---: |
| Warm `start`, one pending input | 0.616, 0.606 | 0.707, 0.668 |
| Same `start` with unrelated history | 10.402, 9.699 | 0.519, 0.513 |
| `claim_delivery`, 100 inputs on a long topic | 506.681, 488.136 | 5.885, 3.517 |

The small case was slightly slower. The large case adds 50,000 messages from the receiver, 5,000 from another sender, 5,000 reactions on the other sender’s messages and 10,000 open offers in a conversation the receiver cannot see. Every sample checks the input ID and the empty task and reaction updates. Even after an unrelated chat write, a warm receiver can reuse unchanged task hints. The first request after loading the large fixture still pays for task visibility checks and took 2.4–3.1 ms on the candidate. A reaction author index replaces per-message probes. It requires one additional row per non-self reaction event, populated once for existing history during migration.

The claim workload has a human root followed by 30,000 agent replies. Each sample claims the final 100 in one call inside a transaction, validates the first three reservations and 97 over-budget decisions, then rolls back. The candidate looks up each human’s last contribution using the sender and topic index. These are deliberately large backlogs. Ordinary short conversations will see a smaller difference.

## Claiming an older root

The long-topic benchmark claims the newest inputs. Claiming the root after other participants have replied also checks whether this worker previously posted an unlinked reply. On a disposable SQLite 3.55.0 fixture with 30,000 replies by another sender, the old parent-only index examined all 30,000 candidates. Migration 0077 replaces that index with a partial index on `(reply_to, sender_id)`. The same lookup now finds no candidates in one seek. The claim still records a warning for a prior unlinked reply by the same agent. The delivery remains unacknowledged.

Run `node --test tests/core/chat/agent-read-cost.test.mjs` after building to exercise the upgrade and inspect the query plan through MCP. The migration rebuilds the reply index at startup and stores one additional sender ID per reply. Top-level posts have no entry.

## Waiting outside the worker

Run [wake settlement](../core/delivery/wake-settlement.test.mjs) and [callback delivery](../core/mcp/mcp-events-service.test.mjs) tests with a controlled clock. They isolate deadlines and slot availability independently of the request measurements above. They cover an old unacknowledged message renewing a hold on later batches, a handled retry blocking unrelated new mail, and obsolete callbacks occupying all four slots. Partial handling, provider cooldowns and explicit retry deadlines still prevent early dispatch. Callback acceptance alone does not measure a host starting work.

## Follow-up after a hosted answer

Run `node --test tests/core/delivery/hosted-reply.test.mjs`. With a controlled clock, a worker answers three seconds after callback acceptance and exits without calling another tool. At four seconds a new human message arrives. With an ordinary reply the prior input remains pending, so the callback waits another 41 seconds. With the matching `acknowledge_input` option on a final answer, the second callback starts on the next 1 ms clock tick. The two-second cooldown still applies to faster replies. This measures a stalled handoff, not typical model time.

## Direct wake size

Run `node --test tests/performance/hosted-context.mjs`. The [fixture](hosted-context.mjs) compares the text part of the same MCP `start` result with and without `include_peers:false`. It checks that an addressed DM, current policy, channel errors and every other field are unchanged. Example byte counts from Node 24.23.0 with SQLite 3.55.0 follow. The structured result carries the same fields separately.

| People | Description bytes per peer | Default | Directory omitted |
| ---: | ---: | ---: | ---: |
| 4 | 0 | 1,290 | 1,192 |
| 12 | 120 | 3,112 | 1,192 |
| 200 | 500 | 115,457 | 1,437 |

This synthetic directory deliberately reaches the principal limit. Smaller workspaces save fewer bytes. The result size does not establish a model latency improvement.

## Local callback through the final answer

Run `python3 scripts/benchmark.py --test tests/performance/hosted-roundtrip.mjs` after building. The [fixture](hosted-roundtrip.mjs) posts a DM through the worker and waits for the real queue to call an in-process webhook. It checks the ID in the event and alternates two managed flows in ABBA order. One uses MCP `start`, `claim_delivery`, `send_message` and `acknowledge_message`. The other uses `claim_delivery` with `wake_for` and `send_message` with `acknowledge_input`. Both read current instructions. Every input must get one callback, one linked reply and a matching confirmation. The fixture discards three warmups per flow and reports the median of 21 trials each. Application time advances three seconds between inputs. The measured clock and dispatch timers run normally. This also exercises a forward wall-clock change while the queue has a relative timer armed. See the [clock and cooldown regressions](../core/delivery/wake-scheduling.test.mjs).

Run both flows without delay, then with a simulated 80 ms round trip per MCP call (40 ms each way, no delay on the callback). The total starts before the owner’s POST and ends at the final MCP response. The fixture also reports time to callback acceptance, time from acceptance through the claim and time from the POST through the reply response. Each median is computed separately. This isolates Relay work on in-memory SQLite. Real networks, host queueing, model execution and browser rendering are outside the measurement.

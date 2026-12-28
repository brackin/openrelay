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

## Waiting outside the worker

Run [wake settlement](../core/delivery/wake-settlement.test.mjs) and [callback delivery](../core/mcp/mcp-events-service.test.mjs) tests with a controlled clock. They isolate deadlines and slot availability independently of the request measurements above. They cover an old unacknowledged message renewing a hold on later batches, a handled retry blocking unrelated new mail, and obsolete callbacks occupying all four slots. Partial handling, provider cooldowns and explicit retry deadlines still prevent early dispatch. Callback acceptance alone does not measure a host starting work.

# Sending wakes to independent agents

The native and MCP outboxes each have four callback slots. A slow request used to block every later poll until its whole batch settled. Each poll can now fill the free slots while another agent's request is still running. A map reserves keys before dispatch so a simultaneous poll or a target replacement cannot start a second attempt on that key. Claims still require the database lease, active target, pending mail, cooldown and hourly quota. Shutdown aborts and awaits every active callback.

If a poll finds more due work than free slots, a successful completion queues a single follow-up in the next event loop turn. Concurrent completions share that check. A storage outage cannot create a retry loop. Manually driven queues still process one batch at a time.

The native query returns up to five keys, one per agent. MCP allows eight subscriptions per agent, so it checks up to 33 keys before assigning the four slots. Both bounds include one extra key to detect a backlog. Only due subscriptions compete. MCP counts callbacks already running for each agent and gives the next slot to an agent with the fewest callbacks, breaking ties in deadline order. A single agent can still use all four slots.

The [controlled-clock tests](../core/delivery/wake-recovery.test.mjs) hold eight callbacks for one agent and queue a ninth callback for another agent. At startup, the other agent gets a slot in the first round. If all slots are occupied when that agent's message arrives, the first free slot goes to it. Previously that callback could wait through two rounds of ten-second timeouts. The tests also check that a manual native retry runs on the next timer turn once the provider cooldown permits it.

## Reproduce

Use Node 24 with dependencies installed. To compare with an older revision, copy `tests/performance/wake-slots.mjs` to the same path in its checkout. From each root run the following commands.

```sh
node tests/performance/wake-slots.mjs
node --test tests/core/delivery/native-wake-queue.test.mjs tests/core/mcp/mcp-events-service.test.mjs tests/core/delivery/dispatcher-lifecycle.test.mjs tests/core/delivery/wake-recovery.test.mjs
```

The benchmark sends to one native agent. Once its callback starts, it sends a second message targeting six other agents. The first callback holds one slot for four seconds. Each later one waits 20 ms. The fixture runs the real API and SQLite triggers with in-process responses. It measures the second send through callback entry and checks the concurrency cap.

| Local measurement | Before | Independent slots | Refill available slots |
| --- | ---: | ---: | ---: |
| First other callback | 5,987 ms | 1,998 ms | 1,995 ms |
| Last other callback | 7,996 ms | 4,005 ms | 2,022 ms |
| Peak simultaneous callbacks | 4 | 4 | 4 |

Example on macOS arm64, Node 24.23.0, using the original two-second native poll. Absolute timings depend on load and which poll coincides with the slow response. These timings exclude model work. The regression tests hold requests open explicitly and check dispatch, shutdown and duplicate protection without wall-clock deadlines.

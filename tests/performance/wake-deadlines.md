# Delivering agent wake signals on time

Before 0.1.84, native and MCP wake requests coalesced for one second. The first eligible request now dispatches immediately. Subsequent requests coalesce during delivery and cooldown. A periodic poll used to add up to another two seconds for native webhooks and a second for MCP. After a committed message, the server can bring its next check forward. A poll that sees a future deadline can also move the timer sooner, using the same bounded query. There is one timer per running transport. Idle polling frequency stays unchanged.

Each dispatcher keeps its deadline query prepared. It skips scans for impossible future timestamps while the database is unchanged and the clock is at or past the last scan. The MCP dispatcher also tracks the next expiry of a previous signing secret. Local writes count even when they only touch the queue. Writes on a second SQLite connection change the data version. A transaction cannot seed this optimization. The [scheduling tests](../core/delivery/wake-scheduling.test.mjs) exercise idle checks, exact expiry and clock rollback.

The SQLite row decides whether to send. Replays skip the hint. A check for a quiet, expired, disconnected, leased, cooling down or already handled recipient never bypasses the transport's normal checks. No extra callback is made just because the timer fires. A manual or stopped outbox stays inactive.

An early check keeps the original safety poll due, including when four callbacks are busy. Failure of one timer hint leaves the committed send, other signals and ordinary polling intact. The fixed-clock tests cover both cases.

## Immediate first wake (0.1.84)

Comparing the previous revision with this change on Node 24.23.0, 20 local trials per transport measured a median of 1,006 ms to 6 ms for native callbacks and 1,006 ms to 7 ms for MCP Events. The respective p95 values went from 1,010 to 8 ms and 1,008 to 10 ms. Copy this benchmark into both checkouts and run the command below. These measure callback entry, before provider or model latency.

## Earlier measurement (0.1.83)

Run `node tests/performance/wake-deadlines.mjs` from the checkout root with Node 24 and installed dependencies. To compare with an older revision, copy this benchmark and `tests/helpers/wake-deadlines.mjs` to the same paths in its checkout. Run `node --test tests/core/delivery/wake-scheduling.test.mjs` for the fixed-clock checks.

One local run used 20 separate in-memory instances. Each sent a Team message at a different offset from 50 to 1,950 ms in 100 ms steps. The benchmark uses the actual worker, delivery triggers, outbox timers and transport code with in-process callbacks. It excludes network transit and model execution. Values are milliseconds from the start of a send to callback entry. The last column measures time past the stored deadline.

| Transport | Median before → after | p95 before → after | Median overdue before → after |
| --- | ---: | ---: | ---: |
| Native | 2,026 → 1,004 | 2,883 → 1,007 | 1,016 → 2 |
| MCP Events | 1,555 → 1,004 | 1,958 → 1,005 | 543 → 1 |

Measurements on macOS arm64 with Node 24.23.0 vary with machine load. Only the deterministic tests assert timer behavior. Both benchmarks and tests check that callbacks respect the stored deadline.

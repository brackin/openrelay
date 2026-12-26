# Counting pending mail for MCP events

An `inbox.ready` callback can be accepted while its messages still await acknowledgment. When new mail arrives, the dispatcher checks whether the receiver is still handling that earlier batch. Recounting every pending delivery on each check used to keep SQLite busy on the server thread even when no callback would run.

The dispatcher now looks up the latest pending wake to decide whether a batch still has work. It checks the original sequence boundary separately when newer mail exists. A handled batch can retire before the attempt limit, leaving newer mail queued. Handling, cooldown and quota checks all precede the count.

A new event counts pending wakes through its batch sequence. After an explicit HTTP 429 on the first attempt, a changed count within that boundary gets a new event ID and body. Otherwise retries reuse the stored bytes and sign them again. Status still reports the current count across the whole inbox.

## Reproduce

Follow the [benchmark setup](README.md) and copy [the benchmark](mcp-event-backlog.mjs) into the same path on `d7639ac`. Run the benchmark on both revisions. Run the regression tests on the candidate.

```sh
node tests/performance/mcp-event-backlog.mjs
node --test tests/core/mcp/mcp-events-service.test.mjs tests/core/delivery/wake-scheduling.test.mjs
```

The fixture seeds an in-memory SQLite database with interleaved deliveries for two recipients. One subscribes. API sends trigger the queue, a virtual clock advances the dispatcher and an in-process callback accepts, drops or delays a response. The 43 held checks span seconds 2 through 44 after acceptance. At second 45 a new event gets a dropped response. More mail arrives before three retries also lose their responses. A final retry succeeds after a real 125 ms delay. The benchmark checks callback counts, exact retry bytes and the boundary between accepted and queued mail.

## Counts per phase

The original runs used Homebrew Node 24.23.0 with SQLite 3.55.0. The benchmark reads `sqlite_version()` from the fixture connection because a dynamically linked library can differ from the version in Node’s build metadata.

Both 20 and 50,000 pending deliveries per recipient gave the same statement counts. The benchmark records `COUNT(*)` statements prepared against `deliveries` inside `runOnce()`.

| Phase | Polls | `d7639ac` | Deferred counts |
| --- | ---: | ---: | ---: |
| First callback | 1 | 1 | 1 |
| Waiting for the receiver to finish | 43 | 43 | 0 |
| New callback with a dropped response | 1 | 1 | 1 |
| Dropped retries with newer mail queued | 3 | 6 | 0 |
| Slow successful retry | 1 | 2 | 0 |

Compare the total Node thread CPU time (`cpuMs`) and elapsed time (`wallMs`) for each phase across alternating runs. Setup and API sends are outside the timed sections. Wall time includes the delayed response. The benefit grows with the backlog because each skipped count would visit the pending rows. Fresh events still pay for one count. Timings depend on host load and exclude network and model latency.

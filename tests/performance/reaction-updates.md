# Quiet reaction updates

The [benchmark](reaction-updates.mjs) times authenticated reads through the built worker with in-memory SQLite. The feed and Inbox use the same reaction query. Inbox timings also include context, task hints and delivery processing. Each case checks the number of updates and any pending message IDs. It reports median wall time and main-thread CPU time in milliseconds over 11 requests after three warmups. Network, disk and model time are outside the measurement.

## Reproduce

Follow the [comparison setup](README.md) with Node 24. Build the candidate and a clean checkout of `d7639ac` with the same [benchmark helpers](README.md#shared-timing). Alternate the order of the two builds on successive runs.

```sh
node tests/performance/reaction-updates.mjs
node --test tests/core/chat/reactions.test.mjs
```

Pass `none`, `light` or `dense` to the benchmark for one workload. All three start with 50,000 Team messages split evenly across four authors.

| Workload | Reaction events | Pending deliveries for the viewer |
| --- | ---: | ---: |
| `none` | 0 | 1 |
| `light` | 1,351, one per 37 messages | 1 |
| `dense` | 150,000, three per message | 0 |

The first two add one addressed message. The current cursor is the global maximum. The saved cursor comes from the viewer's feed, with a few unrelated events still ahead of it. The dense run also checks a new viewer before posting, after one post, after receiving one reaction and after adding 12,500 more posts with no further reactions. This exposes the cost of searching a busy workspace for an infrequent recipient.

## Query plans

The original query required a temporary sort and probed the reaction index for each authored message even with a current cursor. A primary-key lookup now checks for newer events. When at most 256 sequence numbers remain, the event range covers the whole request. For longer ranges, an indexed check for a 257th authored message keeps short histories on the sender indexes.

For longer histories SQLite searches up to 256 sequence numbers from the newest event or from the supplied cursor. This fits a 50-item page plus a lookahead when roughly one in five events qualifies. If the range cannot supply the required rows, the sender indexes answer the full query. A long history with few relevant events can still require a probe per authored message plus the bounded search. Gaps from deleted channels can also trigger this fallback.

The [regression tests](../core/chat/reactions.test.mjs) check both query plans, membership, self-reactions, gaps and exact decimal cursors. Only an additional visible event can set `has_more` on a forward page. The recent page always returns `has_more: false`.

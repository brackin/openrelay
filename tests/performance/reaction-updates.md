# Quiet reaction updates

The [benchmark](reaction-updates.mjs) times authenticated reads through the built worker with in-memory SQLite. The feed and Inbox use the same reaction query. Inbox timings also include context, task hints and delivery processing. Each case checks the number of updates and any pending message IDs. It reports median wall time and main-thread CPU time in milliseconds over 11 requests after three warmups. Network, disk and model time are outside the measurement.

## Reproduce

Follow the [comparison setup](README.md) with Node 24. Build the candidate and a clean checkout of `8aa0593` with the same [benchmark helpers](README.md#shared-timing). Alternate the order of the two builds on successive runs.

```sh
node tests/performance/reaction-updates.mjs
node --test tests/core/chat/reactions.test.mjs
```

Pass a workload name to run a single case. The first three cases start with 50,000 Team messages split evenly across four authors. The sparse case starts with 50,000 messages by the viewer and 5,000 by another author. Only the other author receives reactions.

| Workload | Reaction events | Pending deliveries for the viewer |
| --- | ---: | ---: |
| `none` | 0 | 1 |
| `light` | 1,351, one per 37 messages | 1 |
| `dense` | 150,000, three per message | 0 |
| `sparse` | 5,000, all on the other author's messages | 1 |

Every case except `dense` adds one addressed message. The current cursor is the global maximum. The saved cursor comes from the viewer's feed. It stays at zero in the sparse case, so each wake checks the same 5,000-event range. The dense run also checks a new viewer before posting, after one post, after receiving one reaction and after adding 12,500 more posts with no further reactions. This exposes the cost of searching a busy workspace for an infrequent recipient.

## Query plans

Before migration 0076, a sparse result could make each Inbox read search the 256 newest events and then probe the reaction index once for every message the viewer had written. The sparse fixture exercises this case even when the viewer supplies the last saved cursor.

The server checks the latest event by primary key. If the cursor is current, the read ends there. Otherwise SQLite seeks the author's range in [`reaction_author_events`](../../migrations/0076_reaction_authors.sql) in either direction. The index contains one pointer per reaction event from another person. The sparse fixture has zero matching pointers for the viewer. Events on messages in conversations the author has since left can still require membership checks.

The [regression tests](../core/chat/reactions.test.mjs) check the query plans, backfill, deletion, membership, self-reactions, gaps and 64-bit cursors. The server verifies the sender and current membership before applying the page limit. Only an additional visible event can set `has_more` on a forward page. The recent page always returns `has_more: false`.

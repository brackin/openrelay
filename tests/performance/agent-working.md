# Working statuses after an inbox burst

When a status omits the conversation, `/browser/working` looks back up to an hour to find that agent’s latest read. If another agent has read many messages since then, the backward search must pass those newer reads. On `d7639ac`, SQLite could repeat the same search for every read by the first agent. Equal bursts of N reads could therefore cost roughly N² index visits.

The query now materializes `beat`, which holds at most one conversation per fresh, nonempty status. It does this once per request. The heartbeat branch matches reads to those agents before looking up each message’s conversation. The [query-plan and behavior tests](../core/agents/agent-working.test.mjs) cover both viewer types, tied read times, status expiry, active leases, ACKs and later activity.

## Reproduce

Use Node 24 and separate checkouts of `d7639ac` and the candidate, both with migration 0065. Copy [the benchmark](agent-working.mjs) and its [helpers](README.md#shared-timing) to the comparison checkout. Run from each repository root.

```sh
npm ci
npm run build:server
node tests/performance/agent-working.mjs
```

The owner addresses 5, 200 or 1,000 messages to each of two agents. The first agent picks up Team messages, then the other picks up Projects messages. Both use `/inbox` in pages of 100. A native lease covers the last Team pickup. The benchmark times authenticated browser requests with no status, a status naming Team, and the same text without a conversation.

After expiring the lease, the fixture moves the Team and Projects reads back ten and five minutes respectively. Only a fresh heartbeat can keep Team visible. It then expires the status and finally tries a fresh status over two-hour-old reads. Each case checks the returned agents, conversations and statuses, and compares all thread fields across repeated calls.

Compare the median wall time and main-thread CPU time in milliseconds after two warmups and seven measured calls per case. Alternate builds across runs. Requests include authentication, SQLite, serialization and parsing in the built worker. They exclude network, disk and rendering. A newer read by the status owner can make the original search much cheaper. An active status from an agent with no reads in the hour can still require one unsuccessful search of that window.

## Measurements

On macOS arm64 with Node 24.23.0 and SQLite 3.55.0 (from `SELECT sqlite_version()`), three alternating pairs gave these medians of run medians in milliseconds per request. Both columns compare `d7639ac` with the query change. The host was busy during these runs.

| Pickups per agent | Status | Wall time | Main-thread CPU |
| ---: | --- | ---: | ---: |
| 5 | Unscoped | 0.27 → 0.42 | 0.26 → 0.43 |
| 200 | Unscoped | 9.06 → 1.87 | 7.81 → 1.36 |
| 1,000 | Unscoped | 349.39 → 11.43 | 148.48 → 4.89 |
| 1,000 | Scoped | 8.86 → 20.37 | 4.66 → 5.20 |
| 1,000 | Absent | 8.33 → 6.02 | 3.91 → 5.46 |
| 1,000 | Heartbeat only | 161.09 → 4.91 | 137.19 → 3.27 |
| 1,000 | Expired | 0.51 → 0.23 | 0.49 → 0.18 |
| 1,000 | Two-hour history | 0.12 → 0.26 | 0.12 → 0.20 |

The largest gain came when later reads by another agent made each repeated search expensive. At 1,000 pickups per agent, unscoped CPU medians ranged from 137 to 155 ms before and 3.0 to 5.4 ms after. Small histories and the controls were mixed. Scoped wall time in particular varied from 2.9 to 30.7 ms on the candidate, and the scoped and absent cases used more CPU in the table above. Materializing the status rows adds work even when the latest-read lookup is unnecessary.

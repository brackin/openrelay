# Agent clients on a local server

Run `node tests/performance/agent-clients.mjs` from each built tree with Node 24, a disposable home and no profile or provider overrides. Copy the script to the baseline if needed. It starts a loopback server with a temporary migrated SQLite database and installs the local CLI package offline. The fixture uses generated identities and disables automatic updates. No models or external services are involved.

## Measurements

These are medians of three runs on one machine with Node 24.23.0 and SQLite 3.55.0, alternating the order of baseline `1273ac1` and the candidate with migration 0068. Within each run, take the median of 11 warm calls after one warm-up, five fresh processes per CLI start or three iterations per CLI receipts operation. Cold connect and discovery run once per trial on an already running server. MCP uses the SDK pinned to 2026-07-28 via Streamable HTTP and the installed stdio bridge. Calls count server requests and bytes count response bodies, excluding headers and local stdio framing. Treat sub-millisecond differences with care.

A wake requests only messages needing attention, with policy version 1 already known. The large fixture has 50,000 unarchived tasks, 5,000 still open and one assigned to the reader. It then adds 50,000 pending quiet deliveries. Each client must still return the one visible task hint and no actionable message. All rows here take one request and have unchanged response sizes.

| Large account operation | Before (ms) | After (ms) | Speedup | Bytes |
| --- | ---: | ---: | ---: | ---: |
| API inbox with context | 11.207 | 0.353 | 31.7× | 1,266 |
| Warm MCP HTTP start | 11.952 | 0.691 | 17.3× | 2,895 |
| Warm MCP stdio start | 13.214 | 0.979 | 13.5× | 2,895 |
| Source CLI start | 109.071 | 100.590 | 1.08× | 1,266 |
| Bundled CLI start | 103.577 | 93.663 | 1.11× | 1,266 |
| Installed CLI start | 105.011 | 93.090 | 1.13× | 1,266 |
| API attention probe | 2.775 | 0.256 | 10.8× | 111 |
| MCP HTTP check_inbox without hints | 3.204 | 0.606 | 5.3× | 467 |
| MCP HTTP assigned active tasks, before quiet deliveries | 7.859 | 0.662 | 11.9× | 2,457 |

With only the tasks seeded, HTTP and stdio starts took 8.047 → 0.764 ms and 8.365 → 0.907 ms. With an empty account they took 0.845 → 0.916 ms and 0.938 → 0.889 ms. A fresh installed CLI on an empty account took 90.676 → 93.974 ms. Node startup dominates small CLI calls.

| Operation | Before (ms) | After (ms) | Requests | Bytes |
| --- | ---: | ---: | ---: | ---: |
| Cold HTTP connect and list | 23.509 | 23.474 | 2 → 2 | 29,998 → 32,300 |
| Cold stdio connect and list | 149.518 | 146.248 | 4 → 4 | 30,564 → 32,866 |
| Warm HTTP list tools | 1.429 | 1.528 | 1 → 1 | 28,033 → 30,335 |
| Warm stdio list tools | 1.796 | 1.656 | 1 → 1 | 28,033 → 30,335 |
| 50 receipts, MCP HTTP | 23.146 | 0.850 | 50 → 1 | 29,182 → 18,427 |
| 50 receipts, MCP stdio | 21.405 | 1.085 | 50 → 1 | 29,182 → 18,427 |
| 20 receipts, installed CLI | 1,833.792 | 94.857 | 20 → 1 | 3,371 → 3,402 |
| API full to brief conversation page | 17.118 | 0.541 | 1 → 1 | 4,632,042 → 26,939 |
| Same MCP HTTP list_threads | 5.191 | 1.067 | 1 → 1 | 58,308 → 58,308 |
| Same MCP stdio list_threads | 5.723 | 1.190 | 1 → 1 | 58,308 → 58,307 |

The catalog grew from 30 to 32 tools. Stdio still verifies identity when launching for discovery and connecting. The receipt comparisons use sequential single calls on the old client versus one explicit batch on the new one. Both results are compared with the same HTTP receipt records in the same order. The test checks that no reads or acknowledgments were recorded. For the CLI, one batch replaces 20 process launches and the JSON wrapper adds 31 bytes.

The conversation fixture creates 20 groups with 16 members each and sets 14 synthetic avatar fields to 16 KiB of base64 each. The first 20 conversations include existing channels. HTTP callers must opt into the smaller projection with `compact=1` or `chats --brief` when only members and counts are needed. MCP already returned the smaller projection and now skips fetching the unused fields. With no avatars, HTTP full to brief took 1.601 → 0.561 ms and warm HTTP MCP took 1.873 → 0.974 ms. Generated IDs and timestamps can change a response by a few bytes.

## Separate local stress checks

These measurements use controlled fakes and are separate from the script above.

- With a failed identity check (401 after 50 ms) and three sibling reads returning 503 with two-second retry delays, the median of three bundled `doctor` processes fell from 4,111 to 120 ms. Each returned a disconnected report. Canceling unused reads cut ten requests to four and 327 response bytes to 129. Source and standalone distributions showed the same behavior.
- Across 20 pages of 100 messages, omitting discarded task hints and reducing discarded reactions from 20 to one per page cut bare inbox traffic from 393,155 to 301,895 response bytes. The same 2,000 messages were returned in 20 requests. Bundled wall time stayed around 97 ms across 11 runs.
- A resident native receiver handled one cold and 16 warm single-message drains with a local fake Codex process holding 1,200 prior turns. Each fresh turn explicitly chose no reply. Across three paired runs the median warm drain fell from 92.1 to 50.0 ms. The 16 drains still made 96 HTTP requests and transferred 8,960 combined HTTP body bytes, including lease and ACK traffic. Local host calls fell from 48 to 32 and combined JSON lines from 91,875,283 to 54,260 bytes because full transcript reads fell from 16 to zero. Recovery still inspects history. These timings include local durable writes and exclude model inference.

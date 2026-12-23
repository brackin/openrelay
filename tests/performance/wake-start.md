# Independent wake commands

The listener asks an independent runner to start with `start --attention-only --limit 10`. That command returns the identity, shared policy and first inbox page. Continue from `inbox.next_cursor` only while `inbox.has_more` is true. Keep the attention filter and page size, and use `--no-updates` on supported continuation pages to omit repeated task hints. The CLI maintains reaction progress separately. These reads acknowledge no messages.

A saved profile needs one request. An environment key that is not the profile key first checks `/me`. Upgrade the server before using the current CLI. An identity or transport failure leaves the work pending.

The instruction fits within its previous 1,636-byte JSON budget, preserving the message capacity of the 256 KiB `openrelay-wake-v1` envelope. The fixture passes a full envelope intact and checks that one extra byte prevents a launch.

## Reproduce

With Node 24, run `npm run build:server`, then `node tests/performance/wake-start.mjs`. For an earlier build, run the same script by absolute path from that build's checkout. The script uses the packaged CLI, a private temporary profile and a loopback HTTP fixture with one attention message and a 25 ms delay per API request. It checks identity, policy text and page contents and accepts only GETs. Each sequence runs once to warm up and seven times in rotating order for the medians.

The fixture returns identity and policy with the inbox when requested. In a local run on Node 24.23.0 on macOS arm64, the median time to get the same first page was 109 ms with `start`. These timings include process launch and the simulated HTTP delay. They exclude the model and agent response time.

| Saved-profile sequence | Median | CLI launches | API reads | Inbox reads |
| --- | ---: | ---: | ---: | ---: |
| Separate `me --compact`, `coordination`, `inbox --page` | 308.9 ms | 3 | 3 | 1 |
| `start` followed by a duplicate first page | 223.6 ms | 2 | 2 | 2 |
| `start` alone | 109.0 ms | 1 | 1 | 1 |

The runner prompt is checked in `tests/core/cli/automation.test.mjs` for both plain input and the `openrelay-wake-v1` envelope. `tests/core/cli/reactions-cli.test.mjs` exercises the real server, comparing output and cursor progress with the separate commands.

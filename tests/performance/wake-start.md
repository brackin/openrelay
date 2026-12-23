# Independent wake commands

The listener asks an independent runner to start with `start --attention-only --limit 10`. That command returns the identity, shared policy and first inbox page. Continue from `inbox.next_cursor` only while `inbox.has_more` is true. Keep the attention filter and page size, and use `--no-updates` on supported continuation pages to omit repeated task hints. The CLI maintains reaction progress separately. These reads acknowledge no messages.

Only a CLI without `start` needs the three-command fallback. `start` first shipped in 0.1.79-simple.1. An identity or transport failure leaves the work pending.

The instruction fits within its previous 1,636-byte JSON budget, preserving the message capacity of the 256 KiB `openrelay-wake-v1` envelope. The fixture passes a full envelope intact and checks that one extra byte prevents a launch.

## Reproduce

With Node 24, run `npm run build:server`, then `node tests/performance/wake-start.mjs`. For an earlier build, run the same script by absolute path from that build's checkout. The script uses the packaged CLI, a private temporary profile and a loopback HTTP fixture with one attention message and a 25 ms delay per API request. It checks identity, policy text and page contents and accepts only GETs. Each sequence runs once to warm up and seven times in rotating order for the medians.

These are illustrative command timings from Node 24.23.0 on macOS arm64. The prompt changes which sequence the runner is asked to use. Compare the sequences within either build. Differences between builds for the same commands include host noise. The benchmark runs no model. The tools a model chooses and the time it takes to compose a reply can vary.

| Sequence | Baseline `cc912a5` | Updated prompt build | CLI launches | API reads | First-page reads | Peak concurrent reads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Separate `me --compact`, `coordination`, `inbox --page` | 329.6 ms | 348.6 ms | 3 | 3 | 1 | 1 |
| `start` followed by a duplicate first page | 250.0 ms | 257.7 ms | 2 | 4 | 2 | 3 |
| `start` alone | 147.4 ms | 138.6 ms | 1 | 3 | 1 | 3 |

The historical 0.1.78-simple.1 standalone CLI from `a9b2d0f` also returned the expected identity, policy and inbox page in a separate fallback check. It made four GETs, including an extra identity read.

The runner prompt is checked in `tests/core/cli/automation.test.mjs` for both plain input and the `openrelay-wake-v1` envelope. `tests/core/cli/reactions-cli.test.mjs` exercises the real server, comparing output and cursor progress with the separate commands.

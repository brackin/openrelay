# Transcript style and layout

A long conversation made unrelated DOM updates expensive in Chromium. Removing groups of relational CSS rules in a temporary page identified the unread divider and reply action styles. The renderer now marks the line sharing the unread divider, the presence of replies and the action toolbar, and the row that owns an open reaction picker. The phone's Reply button also uses a sibling selector. The full “New messages” divider and per-message accessible labels stay in the document.

## Reproduce

With Node 24, dependencies and Playwright Chromium installed, run `node tests/performance/transcript-paint.mjs`. To measure the original, copy this script to the same location in a checkout of `cc912a5`. The fixture builds assets from that checkout. Use the same machine and run one browser benchmark at a time.

The fixture loads 90 Team rows and uses reduced motion. It toggles the Jump to latest button, adds or removes a sidebar row, and adds or removes a visually hidden label in a message header. Each mutation forces layout by reading the body height. Each cell is median milliseconds per mutation across five groups of 40, after discarding a warmup group. This measures main-thread style and layout work. It excludes network time and does not measure frame rate or how long a person waits for an entire reply.

| Cumulative step | Desktop jump | Sidebar | Label | Phone jump | Sidebar | Label |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 3.27 | 2.99 | 3.10 | 3.74 | 3.64 | 3.78 |
| Mark the shared unread line | 1.79 | 1.98 | 1.86 | 3.47 | 3.22 | 3.37 |
| Mark rows without replies | 1.21 | 1.27 | 1.47 | 2.22 | 2.18 | 2.48 |
| Record the presence of reaction tools | 0.29 | 0.30 | 0.30 | 1.79 | 1.73 | 2.06 |
| Match the revealed message directly | 0.29 | 0.28 | 0.32 | 0.98 | 0.90 | 1.02 |
| Mark the open picker on its row | 0.28 | 0.28 | 0.33 | 0.29 | 0.27 | 0.31 |

Local Chromium 141 on macOS arm64 with Node 24.23.0, 1280 × 850 and 390 × 850 CSS pixels. Small differences are sensitive to load. Individual stages are diagnostics from development runs. The regression suite checks behavior independently of timing.

After `npm run build:server`, run `node --test tests/browser/messages/message-grouping.test.mjs tests/browser/inbox/live-unread.test.mjs tests/browser/messages/mobile-message-actions.test.mjs tests/browser/messages/message-reactions.test.mjs`. Cover first replies, keyboard focus, thread switches, inline DM dividers, mobile controls and the picker lifecycle.

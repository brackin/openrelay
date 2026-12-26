# Closing a topic

The [owner close route](../../src/conversations/closed-topics.ts) settles pending agent deliveries for a root and its replies. SQLite previously built a list of every agent and probed the delivery index for every message and agent pair. With 1,000 messages and 199 agents, that meant up to 199,000 probes even when only three agents had participated.

The update now finds deliveries by message sequence and checks each pending recipient's kind by primary key. This uses the existing indexes. An agent who received a message before being disabled or archived still counts. [Regression tests](../core/chat/closed-topics.test.mjs) check the query plan, human recipients, inactive agents, previous acknowledgments and other topics.

## Reproduce

Build both revisions with Node 24 following the [benchmark instructions](README.md). Copy [topic-close.mjs](topic-close.mjs) into the same path on the baseline. Run from each checkout's root.

```sh
node tests/performance/topic-close.mjs
node --test tests/core/chat/closed-topics.test.mjs tests/core/chat/owner-questions.test.mjs
```

The benchmark calls `PUT /api/v1/topics/{id}/closed` through the built worker with an owner key and a temporary SQLite database using WAL and full synchronous writes. Each sample closes a fresh Team topic and immediately closes it again. Messages rotate among the owner and three agents, with a delivery to every other member. The full channel has 31 agents plus the owner. Archived agents have no deliveries.

The long topics start with all agent deliveries pending, only those from every hundredth message pending, or none pending. The script checks pending and settled counts and verifies that owner deliveries stay untouched. Timings include authentication, the transaction and response parsing. They exclude setup, network and browser time.

## Comparing runs

Compare the median request and thread CPU times for the first close and repeat separately. Each run discards one warmup pair and measures five pairs per case. Alternate the order of the builds and compare the median of each build's run medians. Time spent writing acknowledgments can dominate the first close when every agent delivery is pending. Repeating the close isolates the cost of finding that there is nothing left to settle.

For the 1,000-message cases, the following counts describe the fixture per topic. The first two rows have identical delivery work. Comparing them shows the cost of adding unrelated agents. The benchmark also includes a 20-message topic with 45 pending deliveries.

| Active agents | Archived agents | Message and agent pairs | Actual deliveries including owner | Pending agent deliveries for every hundredth message | Pending agent deliveries for all messages |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 3 | 0 | 3,000 | 3,000 | 30 | 2,250 |
| 3 | 196 | 199,000 | 3,000 | 30 | 2,250 |
| 31 | 0 | 31,000 | 31,000 | 310 | 30,250 |

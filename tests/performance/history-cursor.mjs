// Compare newest and deep descending pages through the authenticated API on disposable SQLite.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { conversationFixture, origin, worker } from '../helpers/conversation-api.mjs';
import { jsonRequest } from '../helpers/http.mjs';

// Optionally compare another local build on the same fixture under the same host load.
const builds = { current: worker };
if (process.argv[2]) builds.base = (await import(pathToFileURL(process.argv[2]).href)).default;

const inTeam = (seq) => Math.floor((seq - 1) / 5) % 5 !== 4;
const isRoot = (seq) => inTeam(seq) && seq % 5 === 1;
const mixed = [
  ['/threads/thr_team', inTeam],
  ['/team', isRoot],
  ['/threads/thr_team/topics', isRoot],
];
const replies = [['/topics/msg_' + '1'.padStart(32, '0'), (seq) => seq > 1]];
const limit = 30;
const warmup = 3;
const samples = 35;
const median = (times) => +times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3);

async function seed(messages, topicSize) {
  const f = await conversationFixture({ after() {} });
  const browser = { method: 'GET', key: null, headers: { Cookie: await f.session() } };
  assert.equal((await f.call('/channels', browser)).status, 200);
  seedProjectChannel(f.db);
  // Every fifth topic goes to Projects. With topicSize = messages there's one long Team topic.
  f.db.exec(`
    BEGIN;
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages}),
    topics AS (SELECT i, (i-1)/${topicSize} AS topic, (i-1)%${topicSize} AS offset FROM numbers),
    posts AS (SELECT i,topic,CASE WHEN offset>0 THEN printf('msg_%032x',i-offset) END AS root FROM topics)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,topic_root_id,reply_to)
      SELECT printf('msg_%032x',i), CASE WHEN topic%5=4 THEN 'thr_channel_projects' ELSE 'thr_team' END,
        p.id,'text',json_quote(printf('Example project update %64d',i)),i,'fixture',root,root
      FROM posts JOIN principals p ON p.rowid=1+i%4 ORDER BY i;
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
    INSERT INTO browser_message_reads(message_seq,principal_id)
      SELECT seq,'owner' FROM messages WHERE sender_id<>'owner' AND seq<=${messages - 100};
    INSERT INTO deliveries(message_seq,recipient_id)
      SELECT seq,'owner' FROM messages WHERE sender_id<>'owner' AND seq%3=1;
    COMMIT;
  `);
  return { ...f, browser };
}

async function measure(f, [route, include], after, messages) {
  const path = route + '?limit=' + limit + '&order=desc' + (after ? '&after=' + after : '');
  const expected = [];
  for (let seq = after ? after - 1 : messages; seq > 0 && expected.length <= limit; seq--) {
    if (include(seq)) expected.push(seq);
  }
  assert.equal(expected.length, limit + 1);
  const url = origin + '/api/v1' + path;
  const runs = Object.entries(builds).map(([name, api]) => ({ name, api, wall: [], cpu: [] }));
  for (let i = -warmup; i < samples; i++) {
    // Alternate the first caller so neither build always goes first.
    for (const run of runs.reverse()) {
      const usage = process.threadCpuUsage();
      const start = performance.now();
      const { status, data } = await jsonRequest(run.api, f.env, url, f.browser);
      const elapsed = performance.now() - start;
      const { user, system } = process.threadCpuUsage(usage);
      if (i >= 0) {
        run.wall.push(elapsed);
        run.cpu.push((user + system) / 1000);
      }
      assert.equal(status, 200, path);
      const page = data.topics ?? data;
      assert.deepEqual(
        page.items.map((row) => row.seq),
        expected.slice(0, limit),
        path,
      );
      assert.equal(page.next_cursor, String(expected[limit - 1]));
      assert.equal(page.has_more, true);
    }
  }
  return Object.fromEntries(
    runs.map(({ name, wall, cpu }) => [name, { wall_ms: median(wall), cpu_ms: median(cpu) }]),
  );
}

let reportedRuntime = false;
for (const messages of [500, 200000]) {
  for (const [topicSize, routes] of [
    [5, mixed],
    [messages, replies],
  ]) {
    const f = await seed(messages, topicSize);
    try {
      if (!reportedRuntime) {
        // Node can dynamically load a different SQLite version than it was built with.
        const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
        console.log(JSON.stringify({ node: process.version, sqlite, warmup, samples }));
        reportedRuntime = true;
      }
      for (const route of routes) {
        const newest = await measure(f, route, 0, messages);
        const deep = await measure(f, route, 201, messages);
        console.log(JSON.stringify({ messages, route: route[0], newest, deep }));
      }
    } finally {
      f.db.close();
    }
  }
}

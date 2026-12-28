// Time the actual first sidebar page against small and large in-memory conversation lists.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const route = '/threads?sort=activity&order=desc&limit=30';
async function seed(count, shuffled) {
  const f = await conversationFixture({ after() {} });
  await f.identity('observer', 'human');
  const browser = { id: f.owner.id, key: null, headers: { Cookie: await f.session() } };
  assert.equal((await f.call('/team?metadata_only=1', browser)).status, 200);
  // Five people, with the agent absent from half the groups. One group in seven stays empty.
  f.db.exec(`
    CREATE TEMP TABLE groups(i INTEGER PRIMARY KEY, id TEXT);
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${count})
    INSERT INTO groups SELECT i,printf('thr_%032x',i*48271%65537) FROM numbers;
    INSERT INTO threads(id,title,created_by)
      SELECT id,'Group '||i,'owner' FROM groups ORDER BY i;
    INSERT INTO thread_members SELECT g.id,p.id FROM groups g CROSS JOIN principals p
      WHERE p.id<>'muse' OR g.i%2=0;
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      SELECT printf('msg_%032x',i),id,CASE i%3 WHEN 0 THEN 'owner' WHEN 1 THEN 'codex' ELSE 'grok' END,
        'text',json_quote(printf('Example %128d',i)),i,'fixture'
      FROM groups WHERE i%7<>0 ORDER BY ${shuffled ? 'i*19391%32003' : 'i'};
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
  `);
  return { ...f, browser };
}

async function measure(f, who) {
  const expected = f.db
    .prepare(`
    SELECT id FROM threads WHERE (?='owner' OR id IN
      (SELECT thread_id FROM thread_members WHERE principal_id=?))
    ORDER BY COALESCE(last_message_seq,0) DESC,rowid DESC LIMIT 31
  `)
    .all(who.id, who.id);
  const wall = [],
    cpu = [];
  for (let i = -3; i < 7; i++) {
    const thread = process.threadCpuUsage();
    const start = performance.now();
    const { status, data } = await f.call(route, who);
    const elapsed = performance.now() - start;
    const { user, system } = process.threadCpuUsage(thread);
    if (i >= 0) {
      wall.push(elapsed);
      cpu.push((user + system) / 1000);
    }
    assert.equal(status, 200);
    assert.equal(data.has_more, expected.length > 30);
    assert.deepEqual(
      data.items.map((row) => row.id),
      expected.slice(0, 30).map((row) => row.id),
    );
    for (const row of data.items) {
      assert.equal(row.message_count, row.last_message ? 1 : 0);
      assert.equal(
        row.participants.reduce((n, p) => n + p.sent_count, 0),
        row.message_count,
      );
    }
  }
  const median = (times) => +times.sort((a, b) => a - b)[3].toFixed(3);
  return { wall_ms: median(wall), cpu_ms: median(cpu) };
}

for (const [index, groups] of [15, 200, 1500].entries()) {
  for (const shuffled of [false, true]) {
    const f = await seed(groups, shuffled);
    try {
      if (index === 0 && !shuffled) {
        const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
        console.log(JSON.stringify({ node: process.version, sqlite, warmup: 3, samples: 7 }));
      }
      const browser = await measure(f, f.browser);
      const agent = await measure(f, f.a);
      console.log(JSON.stringify({ groups, shuffled, browser, agent }));
    } finally {
      f.db.close();
    }
  }
}

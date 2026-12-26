// Read compact topics and thread history through the worker as an agent, using only in-memory data.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

async function seed(messages, deep) {
  const f = await conversationFixture({ after() {} });
  for (const n of [4, 5, 6]) await f.identity('agent' + n);
  assert.equal((await f.call('/team?metadata_only=1')).status, 200);
  // A topic with three replies, or all subsequent messages replying to the same root.
  const root = deep
    ? "CASE WHEN i>1 THEN 'm1' END"
    : "CASE WHEN i%10 IN (2,5,6) THEN 'm'||(i-i%10+1) END";
  f.db.exec(`
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages}),
      seed AS (SELECT i, ${root} AS root FROM numbers)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to,topic_root_id)
      SELECT 'm'||i,'thr_team',p.id,'text',json_quote(printf('Example %128d',i)),i,'fixture',root,root
      FROM seed JOIN principals p ON p.rowid=1+i%7;
    UPDATE threads SET message_count=${messages}, last_message_seq=${messages} WHERE id='thr_team';
  `);
  f.db
    .prepare(`
    INSERT INTO message_reads(message_seq,principal_id,read_at)
      SELECT m.seq,p.id,CASE WHEN m.seq%3=1 THEN '2026-10-02' ELSE '2026-10-01' END
      FROM messages m CROSS JOIN principals p
      WHERE p.kind='agent' AND m.sender_id<>p.id AND p.id<>? AND m.seq%9<>0
  `)
    .run(f.c.id);
  return f;
}

// Look for a viewer with no replies. Without a sender/topic lookup this scans the entire topic.
async function catchUp(f, messages, viewer, after) {
  const path = '/topics/m1/catch-up?after=' + after + '&limit=10&compact=1';
  const times = [];
  for (let i = 0; i < 14; i++) {
    const at = performance.now();
    const { status, data } = await f.call(path, { key: viewer.key });
    times.push(performance.now() - at);
    assert.equal(status, 200);
    assert.equal(data.my_last_reply_seq, null);
    assert.equal(data.snapshot_seq, messages);
    assert.equal(data.items.length, 10);
    assert.equal(data.items[0].seq, after + 1);
  }
  return {
    first_ms: +times[0].toFixed(3),
    wall_ms: +times
      .slice(3)
      .sort((a, b) => a - b)[5]
      .toFixed(3),
  };
}
async function measure(f, path) {
  const wall = [],
    cpu = [];
  let expected, first;
  for (let i = -3; i < 11; i++) {
    const cpuBefore = process.threadCpuUsage();
    const before = performance.now();
    const { status, data } = await f.call(path + '?order=desc&limit=10&compact=1', {
      key: f.c.key,
    });
    const elapsed = performance.now() - before;
    first ??= elapsed;
    const { user, system } = process.threadCpuUsage(cpuBefore);
    assert.equal(status, 200);
    assert.equal(data.peer_reads.length, 5);
    expected ??= data.peer_reads;
    assert.deepEqual(data.peer_reads, expected);
    if (i >= 0) {
      wall.push(elapsed);
      cpu.push((user + system) / 1000);
    }
  }
  const median = (values) => +values.sort((a, b) => a - b)[5].toFixed(3);
  return { first_ms: +first.toFixed(3), wall_ms: median(wall), cpu_ms: median(cpu) };
}

for (const [index, messages] of [1000, 10000, 50000].entries()) {
  for (const deep of [false, true]) {
    const f = await seed(messages, deep);
    try {
      if (index === 0 && !deep) {
        const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
        console.log({ node: process.version, sqlite, warmup: 3, samples: 11 });
      }
      const topic = await measure(f, '/topics/m1');
      const thread = deep ? undefined : await measure(f, '/threads/thr_team');
      const viewer = deep ? await f.identity('late_reader') : null;
      const catch_up = viewer
        ? {
            beginning: await catchUp(f, messages, viewer, 0),
            recent: await catchUp(f, messages, viewer, messages - 20),
          }
        : undefined;
      console.log(JSON.stringify({ messages, deep, topic, thread, catch_up }));
    } finally {
      f.db.close();
    }
  }
}

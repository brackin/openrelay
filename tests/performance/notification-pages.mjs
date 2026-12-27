// Unread Inbox pages with a warm badge summary and after a workspace write.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const warmup = 3,
  samples = 11,
  limit = 20;
const median = (values) =>
  +values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);

async function measure(read, prepare, unread) {
  const expected = unread.slice(0, limit);
  const wall = [],
    cpu = [];
  for (let i = -warmup; i < samples; i++) {
    await prepare();
    const start = process.threadCpuUsage(),
      at = performance.now();
    const { status, data } = await read('limit=' + limit + '&unread_only=true');
    const elapsed = performance.now() - at;
    const { user, system } = process.threadCpuUsage(start);
    assert.equal(status, 200);
    assert.equal(data.unread_count, unread.length);
    assert.equal(data.has_more, unread.length > limit);
    assert.deepEqual(
      data.items.map((item) => item.seq),
      expected,
    );
    assert.equal(data.next_cursor, expected.at(-1) ?? '0');
    if (i >= 0) {
      wall.push(elapsed);
      cpu.push((user + system) / 1000);
    }
  }
  return { wall_ms: median(wall), cpu_ms: median(cpu) };
}

for (const [index, messages] of [1000, 100000].entries()) {
  const { db, call, session } = await conversationFixture({ after() {} });
  try {
    if (index === 0) {
      const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log({ node: process.version, sqlite, warmup, samples, limit });
    }
    const browser = { key: null, headers: { Cookie: await session() } };
    const read = (params) => call('/browser/notifications?' + params, browser);
    assert.equal((await call('/channels', browser)).status, 200);
    seedProjectChannel(db);
    db.exec(`
      WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages})
      INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at)
        SELECT 'm'||i,CASE WHEN i%10<8 THEN 'thr_team' ELSE 'thr_channel_projects' END,p.id,'text',
          json_quote(printf('Example %240d',i)),i,'fixture','2024-09-01T12:00:00.000Z'
        FROM numbers JOIN principals p ON p.rowid=1+i%4;
      UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
        last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
      INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at)
        SELECT p.id,m.seq,1,CASE WHEN p.kind='agent' THEN '2024-09-01T12:00:01.000Z' END
        FROM messages m CROSS JOIN principals p WHERE p.id<>m.sender_id;
      INSERT INTO browser_message_reads(message_seq,principal_id)
        SELECT message_seq,'owner' FROM deliveries WHERE recipient_id='owner';
    `);
    const recent = db
      .prepare(
        "SELECT message_seq FROM deliveries WHERE recipient_id='owner' ORDER BY message_seq DESC LIMIT ?",
      )
      .all(limit + 1)
      .map((row) => String(row.message_seq));
    const badge = async () => assert.equal((await read('limit=1')).status, 200);
    // Invalidate the summary without changing which messages are unread.
    const write = db.prepare(
      "UPDATE browser_message_reads SET seen_at=seen_at WHERE message_seq=2 AND principal_id='owner'",
    );
    const invalidate = () => assert.equal(write.run().changes, 1);
    const clear = db.prepare(
      "DELETE FROM browser_message_reads WHERE message_seq=? AND principal_id='owner'",
    );
    const restore = db.prepare(
      "INSERT INTO browser_message_reads(message_seq,principal_id) VALUES (?,'owner')",
    );
    for (const count of [0, 1, 15, limit, limit + 1, 'oldest']) {
      const unread = count === 'oldest' ? ['1'] : recent.slice(0, count);
      for (const seq of unread) clear.run(seq);
      const after_badge = await measure(read, badge, unread);
      const after_write = await measure(read, invalidate, unread);
      for (const seq of unread) restore.run(seq);
      console.log(JSON.stringify({ messages, count, after_badge, after_write }));
    }
  } finally {
    db.close();
  }
}

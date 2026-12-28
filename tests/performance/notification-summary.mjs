// In-memory browser notification requests, including old pages and quiet history.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

async function seed(messages) {
  const { db, call, session, b } = await conversationFixture({ after() {} });
  seedProjectChannel(db);
  const browser = { key: null, headers: { Cookie: await session() } };
  assert.equal((await call('/team?metadata_only=1', browser)).status, 200);
  // The final rows are a legacy self-delivery, a quiet delivery and a message from a disabled agent.
  db.exec(`
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages})
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at)
      SELECT 'm'||i,CASE WHEN i%10<6 THEN 'thr_team' ELSE 'thr_channel_projects' END,p.id,'text',
        json_quote(printf('Example %256d',i)),i,'fixture','2024-09-01T12:00:00.000Z'
      FROM numbers JOIN principals p ON p.rowid=1+i%4;
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
    INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at)
      SELECT p.id,m.seq,m.seq%9<>0 AND m.seq<${messages}-1,CASE WHEN m.seq%7=0 THEN '2024-09-01T12:00:01.000Z' END
      FROM messages m CROSS JOIN principals p WHERE p.id<>m.sender_id;
    INSERT INTO deliveries(recipient_id,message_seq) VALUES ('owner',${messages});
  `);
  db.prepare('UPDATE principals SET active=0 WHERE id=?').run(b.id);
  return { db, messages, read: (params) => call('/browser/notifications?' + params, browser) };
}

async function measure({ messages, read }, label, params = 'limit=1') {
  const wall = [],
    cpu = [];
  let reference, first;
  for (let i = -2; i < 9; i++) {
    const start = process.threadCpuUsage(),
      at = performance.now();
    const { status, data } = await read(params);
    const elapsed = performance.now() - at;
    first ??= elapsed;
    const { user, system } = process.threadCpuUsage(start);
    assert.equal(status, 200);
    assert.equal(data.latest_seq, label === 'all quiet' ? '0' : String(messages - 2));
    reference ??= data;
    assert.deepEqual(data, reference);
    if (i >= 0) {
      wall.push(elapsed);
      cpu.push((user + system) / 1000);
    }
  }
  const median = (values) => +values.sort((a, b) => a - b)[4].toFixed(3);
  console.log(
    JSON.stringify({
      messages,
      label,
      first_ms: +first.toFixed(3),
      wall_ms: median(wall),
      cpu_ms: median(cpu),
    }),
  );
}

for (const [index, messages] of [1000, 10000, 50000].entries()) {
  const f = await seed(messages);
  try {
    if (index === 0) {
      const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log({ node: process.version, sqlite, warmup: 2, samples: 9 });
    }
    await measure(f, 'none seen');
    f.db.exec(`INSERT INTO browser_message_reads(message_seq,principal_id)
      SELECT seq,'owner' FROM messages WHERE sender_id<>'owner' AND seq%101<95`);
    await measure(f, 'mostly seen');
    await measure(f, 'unread only', 'limit=20&unread_only=true');
    await measure(f, 'older page', 'limit=20&before=' + messages / 2);
    await measure(f, 'older unread', 'limit=20&unread_only=true&before=' + messages / 2);
    f.db.exec(`INSERT OR IGNORE INTO browser_message_reads(message_seq,principal_id)
      SELECT seq,'owner' FROM messages WHERE sender_id<>'owner'`);
    await measure(f, 'all seen');
    // Make the first empty-page lookup pay the summary cost even on a cached build.
    f.db.exec(
      "UPDATE deliveries SET wake_requested=wake_requested WHERE recipient_id='owner' AND message_seq=1",
    );
    await measure(f, 'empty unread page', 'limit=20&unread_only=true');
    f.db.exec("UPDATE deliveries SET wake_requested=0 WHERE recipient_id='owner'");
    await measure(f, 'all quiet');
  } finally {
    f.db.close();
  }
}

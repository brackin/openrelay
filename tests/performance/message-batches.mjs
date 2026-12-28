// Synthetic in-process API timings. Run from the project root with Node 24.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

async function seed(total) {
  const { db, call, session } = await conversationFixture({ after() {} });
  seedProjectChannel(db);
  const browser = { key: null, headers: { Cookie: await session() } };
  assert.equal((await call('/team?metadata_only=1', browser)).status, 200);
  // Six of each ten messages are in Team. Three are replies to the first.
  db.exec(`
    BEGIN;
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${total}),
      seed AS (SELECT i, CASE WHEN i%10 IN (2,5,6) THEN 'm'||(i-i%10+1) END AS root FROM numbers)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to,topic_root_id)
      SELECT 'm'||i,CASE WHEN i%10 BETWEEN 1 AND 6 THEN 'thr_team' ELSE 'thr_channel_projects' END,
        p.id,'text','"example"',i,'fixture',root,root FROM seed JOIN principals p ON p.rowid=1+i%4;
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
    INSERT INTO deliveries(recipient_id,message_seq)
      SELECT p.id,m.seq FROM messages m CROSS JOIN principals p WHERE m.sender_id<>p.id;
    INSERT INTO message_reads(message_seq,principal_id)
      SELECT message_seq,recipient_id FROM deliveries WHERE recipient_id<>'owner' AND message_seq%9<>0;
    INSERT INTO message_reactions(message_seq,principal_id,emoji)
      SELECT seq,'owner','👍' FROM messages WHERE seq%31=0 AND sender_id<>'owner';
    COMMIT;
  `);
  return { db, get: (path) => call(path, browser) };
}

async function measure({ db, get }, route) {
  const roots = route === 'topics/status';
  const rows = db
    .prepare(`SELECT id FROM messages WHERE thread_id='thr_team'
    ${roots ? 'AND topic_root_id IS NULL' : ''} ORDER BY seq DESC LIMIT ?`)
    .all(roots ? 30 : 50);
  const ids = rows.map((row) => row.id);
  const path = '/threads/thr_team/' + route + '?message_ids=' + ids.join(',');
  const times = [];
  for (let i = -5; i < 21; i++) {
    const start = performance.now();
    const { status, data } = await get(path);
    const elapsed = performance.now() - start;
    assert.equal(status, 200);
    assert.deepEqual(
      data.items.map((row) => row.message_id ?? row.id),
      ids,
    );
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  return {
    route,
    ids: ids.length,
    median_ms: +times[10].toFixed(3),
    p95_ms: +times[19].toFixed(3),
  };
}

for (const [index, messages] of [1000, 10000, 50000].entries()) {
  const fixture = await seed(messages);
  try {
    if (index === 0) {
      const { sqlite } = fixture.db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log({ node: process.version, sqlite, warmup: 5, samples: 21 });
    }
    for (const route of ['receipts', 'reactions', 'topics/status'])
      console.log(JSON.stringify({ messages, ...(await measure(fixture, route)) }));
  } finally {
    fixture.db.close();
  }
}

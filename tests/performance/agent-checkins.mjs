// Time the owner's unread and badge requests after a diagnostic write and again without a write.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const warmup = 2,
  samples = 9;
const checks = ['/probe?attention_only=1', '/coordination'];
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return +((sorted[mid] + sorted[sorted.length - 1 - mid]) / 2).toFixed(3);
};

async function measure(f, messages) {
  const { db, call } = f;
  const browser = { key: null, headers: { Cookie: await f.session() } };
  // A different agent per check forces a real timestamp write even within 30 seconds.
  const agents = await Promise.all(
    Array.from({ length: checks.length * (warmup + samples) }, (_, i) => f.identity('probe' + i)),
  );
  assert.equal((await call('/channels', browser)).status, 200);
  seedProjectChannel(db);
  db.exec(`
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${messages})
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at)
      SELECT 'msg_'||i,CASE WHEN i%10<8 THEN 'thr_team' ELSE 'thr_channel_projects' END,p.id,'text',
        json_quote(printf('Example %240d',i)),i,'fixture','2024-09-01T12:00:00.000Z'
      FROM numbers JOIN principals p ON p.rowid=1+i%4;
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
    INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at)
      SELECT p.id,m.seq,1,CASE WHEN p.kind='agent' THEN '2024-09-01T12:00:01.000Z' END
      FROM messages m CROSS JOIN principals p WHERE p.rowid<=4 AND p.id<>m.sender_id;
    INSERT INTO browser_message_reads(message_seq,principal_id)
      SELECT seq,'owner' FROM messages WHERE sender_id<>'owner' AND seq<${messages}-20;
  `);

  async function refresh() {
    const start = performance.now();
    const unread = await call('/browser/unread?message_ids=msg_1,msg_2,msg_3', browser);
    const badge = await call('/browser/notifications?limit=1', browser);
    const elapsed = performance.now() - start;
    assert.equal(unread.status, 200);
    assert.equal(badge.status, 200);
    return { elapsed, values: [unread.data, badge.data] };
  }
  const reference = await refresh();
  const changes = db.prepare('SELECT total_changes() AS n');
  const after = checks.map(() => []),
    repeat = [];
  for (const [i, agent] of agents.entries()) {
    const index = i % checks.length;
    const before = changes.get().n;
    assert.equal((await call(checks[index], agent)).status, 200);
    assert.equal(changes.get().n, before + 1);
    const first = await refresh(),
      second = await refresh();
    assert.equal(changes.get().n, before + 1);
    assert.deepEqual(first.values, reference.values);
    assert.deepEqual(second.values, reference.values);
    if (i >= checks.length * warmup) {
      after[index].push(first.elapsed);
      repeat.push(second.elapsed);
    }
  }
  console.log({
    messages,
    probe_ms: median(after[0]),
    coordination_ms: median(after[1]),
    repeat_ms: median(repeat),
  });
}

for (const [index, messages] of [1000, 10000, 100000].entries()) {
  const f = await conversationFixture({ after() {} });
  try {
    if (index === 0) {
      const sqlite = f.db.prepare('SELECT sqlite_version() AS version').get().version;
      console.log({ node: process.version, sqlite, warmup, samples });
    }
    await measure(f, messages);
  } finally {
    f.db.close();
  }
}

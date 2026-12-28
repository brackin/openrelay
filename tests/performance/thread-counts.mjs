// Conversation lists, send cost and index space in an isolated SQLite fixture on Node 24.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

// Wall time includes descheduling. Track the event-loop thread's CPU separately.
function timer() {
  const cpu = process.threadCpuUsage();
  const start = performance.now();
  return () => {
    const elapsed = performance.now() - start;
    const { user, system } = process.threadCpuUsage(cpu);
    return { wall_ms: +elapsed.toFixed(3), cpu_ms: (user + system) / 1000 };
  };
}

async function seed(total) {
  const f = await conversationFixture({ after() {} });
  for (const n of [4, 5, 6]) await f.identity('agt_' + String(n).padStart(32, '0'));
  const browser = { key: null, headers: { Cookie: await f.session() } };
  assert.equal((await f.call('/team?metadata_only=1', browser)).status, 200);
  seedProjectChannel(f.db);
  f.db.exec(`
    WITH RECURSIVE groups(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM groups WHERE i<7)
    INSERT INTO threads(id,title,created_by) SELECT printf('thr_%032x', i),'Group '||i,'owner' FROM groups;
    INSERT INTO thread_members SELECT t.id,p.id FROM threads t CROSS JOIN principals p
      WHERE t.id NOT IN ('thr_team','thr_channel_projects');
  `);
  const stop = timer();
  f.db.exec(`
    WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${total})
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
      SELECT printf('msg_%032x',i),CASE WHEN i%10 BETWEEN 1 AND 6 THEN 'thr_team'
        WHEN i%10=7 THEN 'thr_channel_projects' ELSE printf('thr_%032x',(i/10)%8) END,
        p.id,'text',json_quote(printf('Example %128d',i)),i,'fixture'
      FROM numbers JOIN principals p ON p.rowid=1+i%7;
  `);
  const insert = stop();
  f.db.exec(`
    UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
      last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
  `);
  const { bytes } = f.db
    .prepare(
      "SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat WHERE name='messages_thread_sender'",
    )
    .get();
  return { ...f, browser, insert, bytes };
}

async function measure(call, verify) {
  const times = [];
  for (let i = -3; i < 11; i++) {
    const stop = timer();
    const response = await call();
    const elapsed = stop();
    verify(response);
    if (i >= 0) times.push(elapsed);
  }
  const median = (key) => times.map((item) => item[key]).sort((a, b) => a - b)[5];
  return { wall_ms: median('wall_ms'), cpu_ms: median('cpu_ms') };
}

for (const [index, messages] of [1000, 10000, 50000].entries()) {
  const f = await seed(messages);
  try {
    if (index === 0) {
      const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log({ node: process.version, sqlite, warmup: 3, samples: 11 });
    }
    const checkList = ({ status, data }) => {
      assert.equal(status, 200);
      assert.equal(data.items.length, 10);
      assert.equal(
        data.items.reduce((n, t) => n + t.message_count, 0),
        messages,
      );
      for (const t of data.items)
        assert.equal(
          t.participants.reduce((n, p) => n + p.sent_count, 0),
          t.message_count,
        );
    };
    const browser = await measure(
      () => f.call('/threads?sort=activity&order=desc&limit=50', f.browser),
      checkList,
    );
    const agent = await measure(() => f.call('/threads?limit=50'), checkList);
    const send = await measure(
      () => f.send({ thread_id: 'thr_team' }),
      ({ status }) => assert.equal(status, 201),
    );
    console.log(
      JSON.stringify({
        messages,
        browser,
        agent,
        send,
        insert: f.insert,
        index_bytes: f.bytes,
      }),
    );
  } finally {
    f.db.close();
  }
}

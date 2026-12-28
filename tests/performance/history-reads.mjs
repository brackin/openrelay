// Repeated authenticated reads after real replies in a mostly seen workspace.
import { seedProjectChannel } from '../helpers/project-channel.mjs';
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';
import { medianMs } from './timing.mjs';

const f = await conversationFixture({ after() {} });
const { db, call, send } = f;
const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
console.log(JSON.stringify({ node: process.version, sqlite, warmup: 3, samples: 11 }));
const browser = { key: null, headers: { Cookie: await f.session() } };
assert.equal((await call('/channels', browser)).status, 200);
seedProjectChannel(db);
const size = 50000;
db.exec(`
  BEGIN;
  WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${size})
  INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,topic_root_id,reply_to)
    SELECT 'msg_'||i,CASE WHEN i%10<8 THEN 'thr_team' ELSE 'thr_channel_projects' END,p.id,'text',
      json_quote(printf('Example %240d',i)),i,'fixture',
      CASE WHEN i>200 AND i%10<8 THEN 'msg_1' END,CASE WHEN i>200 AND i%10<8 THEN 'msg_1' END
    FROM numbers JOIN principals p ON p.rowid=1+i%4;
  UPDATE threads SET message_count=(SELECT COUNT(*) FROM messages WHERE thread_id=threads.id),
    last_message_seq=(SELECT MAX(seq) FROM messages WHERE thread_id=threads.id);
  INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at)
    SELECT p.id,m.seq,1,CASE WHEN p.kind='agent' THEN m.created_at END
    FROM messages m CROSS JOIN principals p WHERE p.id<>m.sender_id;
  INSERT INTO browser_message_reads(message_seq,principal_id)
    SELECT seq,'owner' FROM messages WHERE sender_id<>'owner' AND seq<=${size}-20;
  INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by)
    SELECT 'task_'||seq,'Task','owner',1,created_at,created_at,'owner' FROM messages;
  INSERT INTO workspace_task_access(task_id,principal_id) SELECT id,'grok' FROM workspace_tasks;
  INSERT INTO workspace_task_access(task_id,principal_id) SELECT id,'muse' FROM workspace_tasks WHERE rowid>${size}-2;
  COMMIT;`);

async function measure(oldGap) {
  const samples = new Map();
  let round = 0;
  async function time(label, request) {
    const start = performance.now();
    const response = await request();
    const elapsed = performance.now() - start;
    if (round >= 3) {
      if (!samples.has(label)) samples.set(label, []);
      samples.get(label).push(elapsed);
    }
    assert.ok(
      response.status === 200 || response.status === 201,
      JSON.stringify(response.data.error),
    );
    return response.data;
  }
  const read = (label, path, auth = browser) => time(label, () => call(path, auth));
  const count = () =>
    db
      .prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.sender_id<>'owner'
    AND NOT EXISTS (SELECT 1 FROM browser_message_reads r WHERE r.message_seq=m.seq AND r.principal_id='owner')`)
      .get().n;
  const initial = count();
  for (; round < 14; round++) {
    await time('send', () =>
      send({
        thread_id: 'thr_team',
        reply_to: 'msg_1',
        mentions: ['owner'],
        content: 'A new reply',
      }),
    );
    const unread = await read('unread', '/browser/unread');
    const badge = await read('badge', '/browser/notifications?limit=1');
    const status = await read('topic', '/threads/thr_team/topics/status?message_ids=msg_1');
    assert.equal(
      unread.conversations.reduce((n, c) => n + c.unread_count, 0),
      initial + round + 1,
    );
    assert.equal(badge.unread_count, initial + round + 1);
    assert.equal(
      status.items[0].unread_count,
      unread.conversations.find((c) => c.thread_id === 'thr_team').unread_count,
    );
    if (oldGap) continue;
    const team = await read('team', '/team?order=desc&limit=20');
    assert.equal(team.topics.items.length, 20);
    const mailbox = await read('mailbox', '/agents/muse/mailbox');
    assert.equal(mailbox.totals.total, 37500);
    const sparse = await read('sparse', '/tasks?limit=20', f.a);
    assert.deepEqual(
      sparse.items.map((t) => t.id),
      ['task_49999', 'task_50000'],
    );
    const dense = await read('dense', '/tasks?limit=20', f.b);
    assert.equal(dense.items.length, 20);
    assert.equal(dense.has_more, true);
  }
  console.log(
    JSON.stringify({
      oldGap,
      ms: Object.fromEntries([...samples].map(([k, v]) => [k, medianMs(v)])),
    }),
  );
}
try {
  await measure(false);
  db.exec("DELETE FROM browser_message_reads WHERE principal_id='owner' AND message_seq=1");
  await measure(true);
} finally {
  db.close();
}

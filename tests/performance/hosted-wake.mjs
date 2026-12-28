// Exercise hosted tool calls against the bundled worker. No host scheduler,
// callback or model runs in this benchmark.
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall } from '../helpers/conversation-api.mjs';
import { measure } from './timing.mjs';

async function fixture(run) {
  const cleanups = [];
  const f = await conversationFixture({
    after(fn) {
      cleanups.push(fn);
    },
  });
  try {
    assert.equal((await f.call('/channels')).status, 200);
    const { sqlite } = f.db.prepare('SELECT sqlite_version() AS sqlite').get();
    console.log(JSON.stringify({ node: process.version, sqlite, workload: run.name }));
    await run(f);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

async function start(f) {
  const { db, owner, a, b } = f;
  const privateThread = (await f.createMessage({ to: [b.id] }, owner)).thread_id;
  const input = await f.createMessage({ thread_id: 'thr_team', mentions: [a.id] }, owner);
  const read = () =>
    mcpCall(f, a.key, 'start', { attention_only: true, known_version: 1, reaction_after: '0' });
  function check(result) {
    const { items, task_updates, reaction_updates } = result.structuredContent.inbox;
    assert.deepEqual(
      items.map((item) => item.id),
      [input.id],
    );
    assert.deepEqual(task_updates.items, []);
    assert.deepEqual(reaction_updates.items, []);
    assert.equal(reaction_updates.next_cursor, '0');
  }
  console.log(JSON.stringify({ small: await measure(read, check) }));
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<55000)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,audience)
    SELECT 'history_'||i,'thr_team',CASE WHEN i<=50000 THEN ? ELSE ? END,
      'text',json_quote('hello'),i,'fixture','all' FROM n`).run(a.id, b.id);
  db.prepare(`UPDATE threads SET message_count=message_count+55000,
    last_message_seq=(SELECT MAX(seq) FROM messages) WHERE id='thr_team'`).run();
  db.prepare(`INSERT INTO message_reactions(message_seq,principal_id,emoji)
    SELECT seq,?,'👍' FROM messages WHERE sender_id=?`).run(owner.id, b.id);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO workspace_tasks(id,title,requester_id,available_to_agents,thread_id,revision,created_at,updated_at,updated_by)
    SELECT 'tsk_'||i,'Private',?,1,?,1,'now','now',? FROM n`).run(
    owner.id,
    privateThread,
    owner.id,
  );
  console.log(JSON.stringify({ large: await measure(read, check) }));
}

async function claim(f) {
  const { db, a, b, owner } = f;
  const root = await f.createMessage({ thread_id: 'thr_team' }, owner);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<30000)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,topic_root_id,reply_to)
    SELECT 'reply_'||i,'thr_team',?,'text',json_quote('Follow-up'),i,'fixture',?,? FROM n`).run(
    b.id,
    root.id,
    root.id,
  );
  db.exec(`UPDATE threads SET message_count=message_count+30000,
    last_message_seq=(SELECT MAX(seq) FROM messages) WHERE id='thr_team'`);
  db.prepare(`INSERT INTO deliveries(recipient_id,message_seq,wake_requested)
    SELECT ?,seq,1 FROM messages ORDER BY seq DESC LIMIT 100`).run(a.id);
  const messages = Array.from({ length: 100 }, (_, i) => ({
    message_id: 'reply_' + (29901 + i),
    revision: 0,
  }));
  const request = () =>
    mcpCall(f, a.key, 'claim_delivery', { attempt: crypto.randomUUID(), messages });
  const check = ({ structuredContent: { items } }) => {
    assert.equal(items.length, 100);
    assert.ok(items.slice(0, 3).every((item) => item.state === 'claimed'));
    assert.ok(items.slice(3).every((item) => item.state === 'limited'));
    db.exec('ROLLBACK');
  };
  console.log(
    JSON.stringify(await measure(request, check, { prepare: () => db.exec('BEGIN IMMEDIATE') })),
  );
}

await fixture(start);
await fixture(claim);

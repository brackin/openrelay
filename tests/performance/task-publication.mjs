// Time task receipts through the built API with a short or long sender history.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';

const warmup = 5;
const samples = 21;

async function measure(operation, request, check) {
  const times = [];
  for (let i = -warmup; i < samples; i++) {
    const start = performance.now();
    const { status, data } = await request(i);
    const elapsed = performance.now() - start;
    assert.equal(status, 200);
    check(data);
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  const percentile = (p) => +times[Math.floor(p * samples)].toFixed(3);
  return { operation, median_ms: percentile(0.5), p95_ms: percentile(0.95) };
}

async function run(tasks, messages, { header = false } = {}) {
  const { db, call, owner, b } = await conversationFixture({ after() {} });
  const key = owner.key;
  try {
    if (header) {
      const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
      console.log(JSON.stringify({ node: process.version, sqlite, warmup, samples }));
    }
    assert.equal((await call('/team?metadata_only=1', { key })).status, 200);
    db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${tasks})
      INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by,thread_id)
        SELECT 'tsk_bench'||i,'Schedule '||i,'owner',1,'2026-01-01','2026-01-01','owner',
          CASE WHEN i%2=0 THEN 'thr_team' END FROM n;
      INSERT INTO workspace_task_access SELECT id,requester_id FROM workspace_tasks WHERE thread_id IS NULL;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${messages})
      INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
        SELECT 'msg_bench'||i,'thr_team','owner','text','"Schedule reviewed"','bench-'||i,'fixture' FROM n;
      UPDATE threads SET message_count=${messages},last_message_seq=(SELECT MAX(seq) FROM messages)
        WHERE id='thr_team';
    `);
    const create = async (body) => {
      const { status, data } = await call('/tasks', { key, body });
      assert.equal(status, 201);
      return data;
    };
    let { task } = await create({ title: 'Confirm schedule', idempotency_key: 'create' });
    const edit = await measure(
      'quiet edit',
      (i) =>
        call('/tasks/' + task.id, {
          key,
          method: 'PATCH',
          body: {
            title: 'Edit ' + i,
            expected_revision: task.revision,
            idempotency_key: 'edit-' + i,
          },
        }),
      (data) => {
        assert.equal(data.task.revision, task.revision + 1);
        assert.equal(data.message, undefined);
        task = data.task;
      },
    );
    console.log(JSON.stringify({ tasks, messages, ...edit }));
    for (const [operation, audience] of [
      ['assignment replay', { requested_to: b.id }],
      ['offer replay', { available_to_agents: true }],
    ]) {
      const body = { title: 'Check schedule', idempotency_key: operation, ...audience };
      const original = await create(body);
      const replay = await measure(
        operation,
        () => call('/tasks', { key, body }),
        (data) => {
          assert.equal(data.replayed, true);
          assert.equal(data.message.id, original.message.id);
        },
      );
      console.log(JSON.stringify({ tasks, messages, ...replay }));
    }
  } finally {
    db.close();
  }
}

await run(30, 30, { header: true });
await run(50000, 30);
await run(50000, 100000);

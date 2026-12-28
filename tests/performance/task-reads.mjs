// Exercise full pages and deep history through the authenticated API on a disposable database.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';
import { measure } from './timing.mjs';

const f = await conversationFixture({ after() {} });
const { db, call } = f;
const rounds = { warmup: 5, samples: 31 };
async function report(label, path, check) {
  const { median } = await measure(
    () => call(path),
    ({ status, data }) => {
      assert.equal(status, 200);
      check(data);
    },
    rounds,
  );
  console.log(JSON.stringify({ label, ...median }));
}

try {
  const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
  console.log(JSON.stringify({ node: process.version, sqlite, ...rounds }));
  await f.expectCall(200, '/channels');
  const page = '/tasks?limit=50';
  db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50)
    INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by)
      SELECT 'tsk_'||i,'Inspect results','muse',1,datetime('now'),datetime('now'),'muse' FROM n;
  `);
  await report('50 short tasks', page, ({ items }) => assert.equal(items.length, 50));
  db.exec("UPDATE workspace_tasks SET thread_id='thr_team'");
  await report('50 linked tasks', page, ({ items }) => {
    assert.equal(items.length, 50);
    assert.ok(items.every((t) => t.conversation.id === 'thr_team' && t.permissions.accept));
  });
  db.prepare('UPDATE workspace_tasks SET description=?, thread_id=NULL').run('x'.repeat(12000));
  await report('50 long descriptions', page, ({ items }) => {
    assert.equal(items.length, 50);
    assert.ok(items.every((t) => t.description_excerpt === 'x'.repeat(240)));
  });
  // Only metadata is projected from history. Keep snapshots small to isolate cursor costs.
  db.exec(`
    UPDATE workspace_tasks SET revision=50000,description='' WHERE id='tsk_1';
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO workspace_task_operations(id,actor_id,operation_key,request_hash,task_id,revision,changed,action,snapshot,created_at)
      SELECT 'op_'||i,'muse',i,'fixture','tsk_1',i,1,'edit','{}',datetime('now') FROM n;
    INSERT INTO workspace_task_history(task_id,revision,operation_id,actor_id,action,snapshot,created_at)
      SELECT task_id,revision,id,actor_id,action,snapshot,created_at FROM workspace_task_operations;
  `);
  for (const [after, latest] of [
    [0, 50000],
    [21, 20],
  ]) {
    await report('history after ' + after, '/tasks/tsk_1/history?after=' + after, (data) => {
      assert.equal(data.items.length, 20);
      assert.equal(data.items[0].revision, latest);
      assert.equal(data.next_cursor, String(latest - 19));
      assert.equal(data.has_more, after === 0);
    });
  }
} finally {
  db.close();
}

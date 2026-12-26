import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('task lists retain every access path, never grant via a stale link, and paginate across the probe limit', async (t) => {
  const f = await conversationFixture(t);
  const { db, call, send, a, b } = f;
  const human = await f.identity('reader', 'human');
  const room = (await send({ to: [a.id, human.id] }, b)).data.message.thread_id;
  const hidden = (await send({ to: [f.c.id] }, b)).data.message.thread_id;
  const add =
    db.prepare(`INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by,thread_id,available_to_agents)
    VALUES(?,'Example',?,1,datetime('now'),datetime('now'),'owner',?,?)`);
  add.run('private', b.id, null, 0);
  add.run('mine', a.id, hidden, 0);
  add.run('room', b.id, room, 0);
  add.run('standalone', b.id, null, 0);
  add.run('offered', b.id, null, 1);
  add.run('hidden', b.id, hidden, 1);
  db.exec(`INSERT INTO workspace_task_access(task_id,principal_id)
    VALUES ('standalone','muse'),('standalone','reader'),('hidden','muse'),('room','muse')`);
  const read = async (viewer, query = '') => {
    const result = await call('/tasks?limit=2' + query, viewer);
    assert.equal(result.status, 200);
    return result.data;
  };
  const ids = (page) => page.items.map((item) => item.id);
  const first = await read(a);
  assert.deepEqual(ids(first), ['mine', 'room']);
  assert.equal(first.has_more, true);
  const next = await read(a, '&after=' + first.next_cursor);
  assert.deepEqual(ids(next), ['standalone', 'offered']);
  assert.equal(next.has_more, false);
  assert.deepEqual(ids(await read(human)), ['room', 'standalone']);
  db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').run(room, human.id);
  assert.deepEqual(ids(await read(human)), ['standalone']);
  db.exec("DELETE FROM workspace_task_access WHERE principal_id='reader'");
  assert.deepEqual(ids(await read(human)), []);
  for (let i = 0; i < 130; i++) add.run('dense_' + i, a.id, null, 0);
  const tail = await read(
    a,
    '&after=' + db.prepare("SELECT rowid AS n FROM workspace_tasks WHERE id='dense_127'").get().n,
  );
  assert.deepEqual(ids(tail), ['dense_128', 'dense_129']);
  assert.equal(tail.has_more, false);
});

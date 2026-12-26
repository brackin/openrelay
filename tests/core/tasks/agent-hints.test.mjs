import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

test('agent hints merge roles in task order, deduplicate and limit only visible work', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0068' });
  const { db, b, call } = f;
  await call('/channels');
  const privateGroup = (await f.send({ to: [f.c.id] })).data.message.thread_id;
  const add =
    db.prepare(`INSERT INTO workspace_tasks(id,title,requester_id,thread_id,revision,created_at,updated_at,updated_by,requested_to,accepted_by,blocked_on,status,available_to_agents,blocked_reason,archived)
    VALUES(?,?,'owner',?,1,datetime('now'),datetime('now'),'owner',?,?,?,?,?,'waiting',?)`);
  function task(
    i,
    {
      thread = 'thr_team',
      requested = null,
      accepted = null,
      blocked = null,
      offer = 0,
      archived = 0,
    } = {},
  ) {
    add.run(
      'tsk_' + i,
      'Task ' + i,
      thread,
      requested,
      accepted,
      blocked,
      blocked ? 'blocked' : accepted ? 'accepted' : 'open',
      offer,
      archived,
    );
  }
  task(1, { thread: privateGroup, requested: b.id });
  task(2, { requested: b.id, accepted: b.id });
  task(3, { thread: privateGroup, offer: 1 });
  task(4, { offer: 1 });
  task(5, { accepted: f.a.id, blocked: b.id });
  task(6, { requested: b.id, archived: 1 });
  task(7, { accepted: b.id });
  task(8, { requested: b.id });
  task(9, { requested: b.id });
  const hints = async () => (await call('/me', b)).data.task_updates;
  const before = await hints();
  migrate(db, 'migrations');
  const after = await hints();
  assert.deepEqual(before, after);
  assert.deepEqual(
    after.items.map((item) => item.id),
    ['tsk_2', 'tsk_4', 'tsk_5', 'tsk_7', 'tsk_8'],
  );
  assert.equal(after.has_more, true);
  assert.deepEqual((await mcpCall(f, b.key, 'start')).structuredContent.inbox.task_updates, after);
  const list = '/tasks?assigned_to=' + b.id + '&status=active&limit=2';
  const first = (await call(list, b)).data;
  assert.deepEqual(
    first.items.map((item) => item.id),
    ['tsk_2', 'tsk_5'],
  );
  assert.equal(first.has_more, true);
  const rest = (await call(list + '&after=' + first.next_cursor, b)).data;
  assert.deepEqual(
    rest.items.map((item) => item.id),
    ['tsk_7', 'tsk_8'],
  );
  const last = (await call(list + '&after=' + rest.next_cursor, b)).data;
  assert.deepEqual(
    last.items.map((item) => item.id),
    ['tsk_9'],
  );
  assert.equal(last.has_more, false);
  db.exec("UPDATE workspace_tasks SET archived=1 WHERE id='tsk_2'");
  assert.equal((await hints()).has_more, false);
});

test('attention-only reads skip quiet history while ordinary reads keep it', async (t) => {
  const { send, db, b, call } = await conversationFixture(t);
  const quiet = (await send({ to: [b.id] })).data.message;
  db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.seq);
  const statements = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (sql.includes('wake_requested = 1') && sql.includes('FROM deliveries')) statements.push(sql);
    return prepare(sql);
  };
  assert.equal((await call('/probe?attention_only=1', b)).data.pending, false);
  assert.equal((await call('/probe', b)).data.pending, true);
  const addressed = (await send({ to: [b.id] })).data.message;
  const inbox = async (query = '') =>
    (await call('/inbox' + query, b)).data.items.map((item) => item.id);
  assert.deepEqual(await inbox('?attention_only=1'), [addressed.id]);
  assert.deepEqual(await inbox(), [quiet.id, addressed.id]);
  assert.equal(statements.length, 2);
  for (const sql of statements) {
    const plan = prepare('EXPLAIN QUERY PLAN ' + sql)
      .all()
      .map((r) => r.detail)
      .join('\n');
    assert.match(plan, /deliveries_pending_attention/);
  }
  assert.equal(
    (await call('/messages/' + addressed.id + '/ack', { ...b, method: 'POST' })).status,
    200,
  );
  assert.equal((await call('/probe?attention_only=1', b)).data.pending, false);
  assert.deepEqual(await inbox('?include_acked=1&attention_only=1'), [addressed.id]);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';
import { observeQueries, planText } from '../../helpers/query-plans.mjs';
import { migrate } from '../../../server/sqlite.mjs';

test('agent hints merge roles in task order, deduplicate and limit only visible work', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0068' });
  const { db, b, call } = f;
  await call('/channels');
  const privateGroup = (await f.createMessage({ to: [f.c.id] })).thread_id;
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
  const { createMessage, db, b, call } = await conversationFixture(t);
  const quiet = await createMessage({ to: [b.id] });
  db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.seq);
  const statements = [];
  observeQueries(db, (sql, explain) => {
    if (sql.includes('wake_requested = 1') && sql.includes('FROM deliveries'))
      statements.push(explain);
  });
  assert.equal((await call('/probe?attention_only=1', b)).data.pending, false);
  assert.equal((await call('/probe', b)).data.pending, true);
  const addressed = await createMessage({ to: [b.id] });
  const inbox = async (query = '') =>
    (await call('/inbox' + query, b)).data.items.map((item) => item.id);
  assert.deepEqual(await inbox('?attention_only=1'), [addressed.id]);
  assert.deepEqual(await inbox(), [quiet.id, addressed.id]);
  assert.equal(statements.length, 2);
  for (const explain of statements)
    assert.match(planText(explain()), /deliveries_pending_attention/);
  assert.equal(
    (await call('/messages/' + addressed.id + '/ack', { ...b, method: 'POST' })).status,
    200,
  );
  assert.equal((await call('/probe?attention_only=1', b)).data.pending, false);
  assert.deepEqual(await inbox('?include_acked=1&attention_only=1'), [addressed.id]);
});

test('warm MCP wakes reuse only the viewer’s current task hints across chat writes', async (t) => {
  const f = await conversationFixture(t);
  const { db, a, b, owner } = f;
  await f.call('/channels', a);
  await f.call('/channels', b);
  const group = (await f.createMessage({ to: [a.id] }, owner)).thread_id;
  db.prepare(`INSERT INTO workspace_tasks(id,title,requester_id,thread_id,available_to_agents,revision,created_at,updated_at,updated_by)
    VALUES('offer','Review','owner',?,1,1,'now','now','owner')`).run(group);
  const prepare = db.prepare.bind(db);
  let scans = 0;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.includes('FROM workspace_tasks') && sql.includes('available_to_agents')) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        scans++;
        return all(...args);
      };
    }
    return statement;
  };
  const hints = async (agent) =>
    (
      await mcpCall(f, agent.key, 'start', { attention_only: true })
    ).structuredContent.inbox.task_updates.items.map((row) => row.title);
  assert.deepEqual(await hints(a), ['Review']);
  assert.deepEqual(await hints(b), []);
  const initial = scans;
  assert.ok(initial >= 2);
  await f.createMessage({ thread_id: 'thr_team' }, owner);
  assert.deepEqual(await hints(a), ['Review']);
  assert.deepEqual(await hints(b), []);
  assert.equal(scans, initial);
  db.exec("UPDATE workspace_tasks SET title='Edited',revision=2");
  assert.deepEqual(await hints(a), ['Edited']);
  db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').run(group, a.id);
  assert.deepEqual(await hints(a), []);
  assert.deepEqual(await hints(b), []);
});

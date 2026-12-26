import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { conversationFixture, hash, origin } from '../../helpers/conversation-api.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { migrate, openDatabase, tx } from '../../../server/sqlite.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';

const { taskChangeToken } = await importSource(
  "export { taskChangeToken } from './src/tasks/task-records.ts';",
);
const key = () => crypto.randomUUID();
async function create(f, body, actor = f.a) {
  const response = await f.call('/tasks', {
    key: actor.key,
    body: { title: 'Check the itinerary', idempotency_key: key(), ...body },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data.task;
}
async function changes(f, cookie) {
  const response = await f.call('/browser/changes', {
    key: null,
    headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.match(response.data.tasks, /^[a-f0-9]{64}$/);
  return response.data.tasks;
}

test('task change tokens reveal only readable tasks and invalidate when conversation access is revoked', async (t) => {
  const f = await conversationFixture(t),
    observer = await f.identity('task_observer', 'human');
  const cookie = await f.session(observer),
    ownerCookie = await f.session();
  const empty = await changes(f, cookie),
    ownerEmpty = await changes(f, ownerCookie);
  const task = await create(f, { description: 'Private draft' });
  assert.equal(
    await changes(f, cookie),
    empty,
    'private task creation is invisible to an unrelated human observer',
  );
  assert.notEqual(
    await changes(f, ownerCookie),
    ownerEmpty,
    'workspace owner can discover the task',
  );
  const changed = await f.call('/tasks/' + task.id, {
    method: 'PATCH',
    body: {
      title: 'Private correction',
      expected_revision: task.revision,
      idempotency_key: key(),
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(
    await changes(f, cookie),
    empty,
    'private task content changes do not affect the token',
  );

  const root = (await f.send({ to: [observer.id], content: 'Our shared discussion' })).data.message;
  const shared = await create(f, { thread_id: root.thread_id, source_message_id: root.id });
  const visible = await changes(f, cookie);
  assert.notEqual(visible, empty);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(root.thread_id, observer.id);
  assert.equal(
    await changes(f, cookie),
    empty,
    'revocation removes the task from the readable snapshot',
  );
  assert.equal((await f.call('/tasks/' + shared.id, { key: observer.key })).status, 404);
  f.db.prepare('INSERT INTO thread_members VALUES(?,?)').run(root.thread_id, observer.id);
  assert.equal(await changes(f, cookie), visible);
  f.db
    .prepare('UPDATE thread_members SET principal_id=? WHERE thread_id=? AND principal_id=?')
    .run(f.b.id, root.thread_id, observer.id);
  assert.equal(await changes(f, cookie), empty);
});

test('task reads and successful no-ops are quiet while a deadline change updates the shared token', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  let task = await create(f, {
    due_at: '2026-12-01T17:30:00-08:00',
    due_timezone: 'America/Los_Angeles',
  });
  assert.equal(task.due_at, '2026-12-02T01:30:00.000Z');
  const initial = await changes(f, cookie);
  await f.call('/tasks/' + task.id);
  await f.call('/tasks/' + task.id + '/history');
  const response = await f.call('/tasks/' + task.id, {
    method: 'PATCH',
    body: {
      title: task.title,
      expected_revision: task.revision,
      idempotency_key: key(),
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.changed, false);
  assert.equal(await changes(f, cookie), initial);
  const changed = await f.call('/tasks/' + task.id, {
    method: 'PATCH',
    body: {
      due_at: null,
      expected_revision: task.revision,
      idempotency_key: key(),
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  task = changed.data.task;
  assert.equal(task.due_at, null);
  assert.equal(task.completed_at, null, 'a deadline is not an actual completion timestamp');
  assert.notEqual(await changes(f, cookie), initial);
});

test('alternating browsers reuse their own task digest across unrelated chat writes', async (t) => {
  const f = await conversationFixture(t);
  const owner = await f.session();
  const observer = await f.session(await f.identity('observer', 'human'));
  // Enroll Team before warming the cache. First enrollment changes membership.
  assert.equal((await f.call('/team?metadata_only=1')).status, 200);
  const task = await create(f, {});
  const visible = hash(JSON.stringify([[task.id, task.revision]]));
  const empty = hash('[]');
  const prepare = f.db.prepare.bind(f.db);
  let scans = 0;
  f.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.includes('FROM workspace_tasks')) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => {
        scans++;
        return get(...args);
      };
    }
    return statement;
  };
  const poll = async () => {
    assert.equal(await changes(f, owner), visible);
    assert.equal(await changes(f, observer), empty);
  };
  await poll();
  assert.equal(scans, 2);
  const sent = await f.send({ thread_id: 'thr_team' });
  assert.equal(sent.status, 201);
  await poll();
  const path = '/messages/' + sent.data.message.id;
  assert.equal((await f.call(path, { key: f.b.key })).status, 200);
  await poll();
  assert.equal((await f.call(path + '/ack', { key: f.b.key, body: {} })).status, 200);
  await poll();
  assert.equal(scans, 2);
});

test('standalone grants and the current role affect access without a task revision', async (t) => {
  const f = await conversationFixture(t);
  const observer = await f.identity('observer', 'human');
  const cookie = await f.session(observer);
  const task = await create(f, {});
  const visible = hash(JSON.stringify([[task.id, task.revision]]));
  const empty = hash('[]');
  const token = () => changes(f, cookie);
  assert.equal(await token(), empty);
  f.db.prepare('INSERT INTO workspace_task_access VALUES(?,?)').run(task.id, observer.id);
  assert.equal(await token(), visible);
  f.db.exec("UPDATE workspace_task_access SET principal_id='owner' WHERE principal_id='observer'");
  assert.equal(await token(), empty);
  f.db.exec(
    "UPDATE principals SET kind='human' WHERE id='owner'; UPDATE principals SET kind='owner' WHERE id='observer'",
  );
  assert.equal(await token(), visible);
  f.db.exec("UPDATE principals SET kind='human' WHERE id='observer'");
  assert.equal(await token(), empty);
  f.db.exec("UPDATE workspace_task_access SET principal_id='observer' WHERE principal_id='owner'");
  assert.equal(await token(), visible);
  f.db.exec("DELETE FROM workspace_task_access WHERE principal_id='observer'");
  assert.equal(await token(), empty);
});

test('a rolled-back digest cannot poison a later commit, even at the same counter value', async (t) => {
  const directory = await tempDirectory(t, 'openrelay-task-token-');
  const file = join(directory, 'tasks.sqlite');
  const db = openDatabase(file);
  t.after(() => db.close());
  migrate(db, 'migrations');
  db.exec("INSERT INTO principals(id,name,kind) VALUES('owner','Owner','owner')");
  const token = () => taskChangeToken(db, 'owner');
  const empty = hash('[]');
  assert.equal(token(), empty);
  const insert = db.prepare(`INSERT INTO workspace_tasks
    (id,title,requester_id,revision,created_at,updated_at,updated_by)
    VALUES(?,'Check plans','owner',1,'now','now','owner')`);
  assert.throws(
    () =>
      tx(db, () => {
        insert.run('discarded');
        assert.equal(token(), hash('[["discarded",1]]'));
        throw new Error('roll back');
      }),
    /roll back/,
  );
  insert.run('saved');
  assert.equal(token(), hash('[["saved",1]]'));
  const writer = openDatabase(file);
  t.after(() => writer.close());
  writer.exec('UPDATE workspace_tasks SET revision=2');
  assert.equal(token(), hash('[["saved",2]]'));
  db.exec('UPDATE principals SET active=0');
  assert.equal(token(), empty);
  db.exec('UPDATE principals SET active=1');
  assert.equal(token(), hash('[["saved",2]]'));
  db.exec('DELETE FROM workspace_tasks');
  assert.equal(token(), empty);
});

test('task tokens stay exact before migration and with an unavailable revision', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0067' });
  const cookie = await f.session();
  assert.equal(await changes(f, cookie), hash('[]'));
  const task = await create(f, {});
  const digest = (revision) => hash(JSON.stringify([[task.id, revision]]));
  assert.equal(await changes(f, cookie), digest(1));
  migrate(f.db, 'migrations');
  assert.equal(await changes(f, cookie), digest(1));
  f.db.exec('DELETE FROM task_token_revision; UPDATE workspace_tasks SET revision=2');
  assert.equal(await changes(f, cookie), digest(2));
  f.db.exec('UPDATE workspace_tasks SET revision=3');
  assert.equal(await changes(f, cookie), digest(3));
});

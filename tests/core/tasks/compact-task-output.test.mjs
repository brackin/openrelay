import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const okay = (response) => {
  assert.ok(response.status >= 200 && response.status < 300, JSON.stringify(response.data));
  return response.data;
};
const state = async (f) =>
  Promise.all(
    [
      'workspace_tasks',
      'workspace_task_operations',
      'workspace_task_history',
      'messages',
      'deliveries',
      'native_wake_queue',
    ].map((table) => f.db.prepare('SELECT * FROM ' + table).all()),
  );
const noBodies = (task) => {
  for (const name of [
    'description',
    'result',
    'blocked_reason',
    'description_excerpt',
    'result_excerpt',
    'blocked_reason_excerpt',
  ])
    assert.equal(Object.hasOwn(task, name), false, name);
};

test('compact task receipts preserve original retry snapshots and current permissions without repeating bodies or effects', async (t) => {
  const f = await conversationFixture(t);
  const input = {
    title: 'Reconcile sources',
    description: '界🙂'.repeat(3000),
    requested_to: f.b.id,
    due_at: '2026-12-04T15:00:00Z',
    due_timezone: 'America/Los_Angeles',
    idempotency_key: 'compact-task-create',
  };
  const created = okay(await f.call('/tasks?compact=1', { body: input }));
  const id = created.task.id;
  noBodies(created.task);
  assert.equal(created.task.revision, 1);
  assert.equal(created.task.requested_to, f.b.id);
  assert.equal(Date.parse(created.task.due_at), Date.parse(input.due_at));
  assert.equal(created.changed, true);
  assert.equal(created.replayed, false);
  assert.ok(created.message.id);
  const afterCreate = await state(f);
  const full = okay(await f.call('/tasks', { body: input }));
  assert.equal(full.replayed, true);
  assert.equal(full.changed, true);
  assert.equal(full.task.description, input.description);
  assert.equal(full.message.id, created.message.id);
  assert.deepEqual(await state(f), afterCreate);
  assert.ok(JSON.stringify(created).length < JSON.stringify(full).length / 3);
  const accepted = okay(
    await f.call('/tasks/' + id + '/accept?compact=1', {
      key: f.b.key,
      body: { expected_revision: 1, idempotency_key: 'compact-task-accept' },
    }),
  );
  noBodies(accepted.task);
  assert.equal(accepted.task.permissions.progress, true);
  const finish = {
    expected_revision: 2,
    result: 'Confirmed. '.repeat(600),
    idempotency_key: 'compact-task-finish',
  };
  const completed = okay(
    await f.call('/tasks/' + id + '/complete?compact=1', { key: f.b.key, body: finish }),
  );
  noBodies(completed.task);
  assert.equal(completed.task.status, 'done');
  okay(
    await f.call('/tasks/' + id + '/reopen', {
      key: f.b.key,
      body: { expected_revision: 3, idempotency_key: 'compact-task-reopen' },
    }),
  );
  okay(
    await f.call('/tasks/' + id + '/release', {
      key: f.b.key,
      body: { expected_revision: 4, idempotency_key: 'compact-task-release' },
    }),
  );
  const afterReopen = await state(f);
  const replay = okay(
    await f.call('/tasks/' + id + '/complete?compact=1', { key: f.b.key, body: finish }),
  );
  assert.equal(replay.replayed, true);
  assert.equal(replay.task.status, 'done');
  assert.equal(replay.task.revision, 3);
  assert.equal(
    replay.task.permissions.accept,
    true,
    'permission is computed from the current reopened task',
  );
  assert.equal(replay.task.permissions.progress, false);
  noBodies(replay.task);
  assert.deepEqual(await state(f), afterReopen, 'retry repeats no transition, delivery or wake');
  const fullReplay = okay(
    await f.call('/tasks/' + id + '/complete', { key: f.b.key, body: finish }),
  );
  assert.equal(fullReplay.task.result, finish.result.trim());
  assert.equal(fullReplay.task.revision, 3);
  assert.equal(fullReplay.task.permissions.accept, true);
  const current = okay(await f.call('/tasks/' + id));
  assert.equal(current.task.status, 'open');
  assert.equal(current.task.revision, 5);
  const compact = okay(await f.call('/tasks/' + id + '?compact=1'));
  assert.equal(Object.hasOwn(compact.task, 'description'), false);
  assert.equal(Array.from(compact.task.description_excerpt).length, 240);
  for (const field of [
    'id',
    'revision',
    'permissions',
    'status',
    'requested_to',
    'accepted_by',
    'due_at',
    'context_unavailable',
  ])
    assert.deepEqual(compact.task[field], current.task[field], field);
  const list = okay(await f.call('/tasks?compact=1&limit=1'));
  assert.equal(list.items[0].id, id);
  assert.equal(list.items[0].description_excerpt, compact.task.description_excerpt);
  assert.ok(Object.hasOwn(list, 'next_cursor'));
  assert.ok(Object.hasOwn(list, 'has_more'));
  const history = okay(await f.call('/tasks/' + id + '/history/3?compact=1'));
  assert.equal(history.historical, true);
  assert.equal(history.current_revision, 5);
  assert.equal(history.task.status, 'done');
  assert.equal(history.task.result_excerpt, finish.result.slice(0, 240));
  assert.equal((await f.call('/tasks/' + id + '?compact=1', { key: f.c.key })).status, 404);
});

test('task compact validation, assignment guidance and revision errors leave durable state untouched', async (t) => {
  const f = await conversationFixture(t),
    before = await state(f);
  const body = { title: 'No side effects', idempotency_key: 'invalid-compact-task' };
  for (const query of ['compact=true', 'compact=', 'compact=1&compact=1']) {
    assert.equal((await f.call('/tasks?' + query, { body })).status, 400);
    assert.deepEqual(await state(f), before);
  }
  for (const requested_to of ['any', 'agt_missing']) {
    const invalid = await f.call('/tasks', { body: { ...body, requested_to } });
    assert.equal(invalid.status, 400);
    assert.match(
      invalid.data.error.message,
      requested_to === 'any' ? /--any-agent/ : /requested_to.*active person/,
    );
    assert.deepEqual(await state(f), before);
  }
  const task = okay(await f.call('/tasks', { body })).task;
  const beforeEdit = await state(f);
  const invalid = await f.call('/tasks/' + task.id, {
    method: 'PATCH',
    body: { revision: 1, title: 'Wrong name', idempotency_key: 'wrong-field' },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.data.error.message, /revision.*expected_revision/);
  assert.deepEqual(await state(f), beforeEdit);
});

test('available boolean aliases preserve task filtering and page boundaries', async (t) => {
  const f = await conversationFixture(t);
  okay(
    await f.call('/tasks', {
      body: { title: 'Any agent', available_to_agents: true, idempotency_key: 'available-alias' },
    }),
  );
  okay(
    await f.call('/tasks', { body: { title: 'Ordinary task', idempotency_key: 'ordinary-alias' } }),
  );
  for (const [word, digit] of [
    ['true', '1'],
    ['false', '0'],
  ]) {
    assert.deepEqual(
      okay(await f.call('/tasks?available=' + word)),
      okay(await f.call('/tasks?available=' + digit)),
    );
  }
  assert.equal(okay(await f.call('/tasks?available=true')).items.length, 1);
  assert.equal(okay(await f.call('/tasks?available=false')).items.length, 2);
});

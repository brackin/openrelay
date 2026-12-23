import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';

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

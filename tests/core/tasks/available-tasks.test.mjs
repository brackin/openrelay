import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

const create = (f, input = {}, actor = f.a) =>
  f.call('/tasks', {
    key: actor.key,
    body: { title: 'Check the plan', idempotency_key: crypto.randomUUID(), ...input },
  });
const change = (f, task, action, input = {}, actor = f.a) =>
  f.call('/tasks/' + task.id + (action ? '/' + action : ''), {
    key: actor.key,
    method: action ? 'POST' : 'PATCH',
    body: { expected_revision: task.revision, idempotency_key: crypto.randomUUID(), ...input },
  });
const okay = (response) => {
  assert.ok(response.status >= 200 && response.status < 300, JSON.stringify(response.data));
  return response.data.task;
};
const messages = async (f, task) =>
  f.db
    .prepare("SELECT * FROM messages WHERE json_extract(content,'$.task_id')=? ORDER BY seq")
    .all(task.id);
const deliveries = async (f, task) =>
  f.db
    .prepare(
      "SELECT d.* FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE json_extract(m.content,'$.task_id')=? ORDER BY d.message_seq,d.recipient_id",
    )
    .all(task.id);
const listed = async (f, query = '?available=1', actor = f.b) =>
  (await f.call('/tasks' + query, { key: actor.key })).data.items.map((task) => task.id);

test('available work is an explicit sharing choice with one durable alert per other active agent and retry', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('viewer', 'human'),
    inactive = await f.identity('inactive');
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(inactive.id);
  const privateTask = okay(await create(f));
  assert.equal(privateTask.available_to_agents, false);
  await f.expectCall(404, '/tasks/' + privateTask.id, { key: f.b.key });
  const input = { available_to_agents: true, idempotency_key: 'available-once' };
  const responses = await Promise.all([create(f, input), create(f, input)]);
  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [200, 201],
    JSON.stringify(responses),
  );
  const task = okay(responses[0]);
  assert.equal(task.id, responses[1].data.task.id);
  assert.equal(responses[0].data.message.id, responses[1].data.message.id);
  assert.equal(task.available_to_agents, true);
  assert.equal(task.requested_to, null);
  assert.equal(task.accepted_by, null);
  assert.equal(task.thread_id, null, 'private notifications do not invent a source scope');
  assert.equal(task.permissions.accept, true);
  await f.expectCall(404, '/tasks/' + task.id, { key: human.key });
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: f.owner.key })).data.task.permissions.accept,
    false,
  );
  await expectStatus(403, change(f, task, 'accept', {}, f.owner));
  const alerts = await messages(f, task),
    delivered = await deliveries(f, task);
  assert.equal(alerts.length, 2);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered.map((row) => row.recipient_id).sort(), [f.b.id, f.c.id].sort());
  assert.ok(delivered.every((row) => row.wake_requested === 1 && row.acked_at === null));
  for (const alert of alerts) {
    assert.equal(JSON.parse(alert.content).event, 'available');
    assert.equal(
      f.db.prepare('SELECT kind FROM threads WHERE id=?').get(alert.thread_id).kind,
      'direct',
    );
  }
  assert.deepEqual(
    f.db
      .prepare('SELECT principal_id FROM native_wake_queue ORDER BY principal_id')
      .all()
      .map((row) => row.principal_id),
    [f.b.id, f.c.id].sort(),
  );
  assert.deepEqual(await listed(f), [task.id]);
  assert.deepEqual(await listed(f, '?available=0'), [task.id]);
  // The requester sees the private task only with the availability filter off.
  for (const [word, digit, expected] of [
    ['true', '1', [task.id]],
    ['false', '0', [privateTask.id, task.id]],
  ]) {
    const page = await f.call('/tasks?available=' + word);
    assert.deepEqual(page.data, (await f.call('/tasks?available=' + digit)).data);
    assert.deepEqual(
      page.data.items.map((item) => item.id),
      expected,
    );
  }
  for (const path of ['/me', '/inbox?attention_only=1']) {
    const updates = (await f.call(path, { key: f.b.key })).data.task_updates;
    assert.equal(updates.items[0].id, task.id);
    assert.equal(updates.items[0].available_to_agents, true);
    assert.equal(
      updates.items.some((item) => item.id === privateTask.id),
      false,
    );
  }
  const newcomer = await f.identity('newcomer');
  assert.deepEqual(
    await listed(f, '?available=1', newcomer),
    [task.id],
    'new agents can discover already available work',
  );
  assert.equal((await f.call('/me', { key: newcomer.key })).data.task_updates.items[0].id, task.id);
  assert.equal((await messages(f, task)).length, 2, 'discovery does not send more notifications');
});

test('assignments and offers only require a recipient name for private delivery', async (t) => {
  const f = await conversationFixture(t);
  const { thread_id } = await f.createMessage({ to: [f.b.id, f.c.id] });
  f.db.prepare("UPDATE principals SET name=x'41' WHERE id=?").run(f.b.id);
  for (const input of [{ requested_to: f.b.id }, { available_to_agents: true }]) {
    const group = await create(f, { ...input, thread_id });
    assert.equal(group.status, 201);
    assert.equal(group.data.message.thread_id, thread_id);
    await expectStatus(503, create(f, input));
  }
});

test('conversation availability includes only current active agent members and never widens linked context', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('participant', 'human');
  const source = await f.createMessage({ to: [f.b.id, human.id] });
  const response = await create(f, {
    available_to_agents: true,
    thread_id: source.thread_id,
    source_message_id: source.id,
    post_to_chat: {},
  });
  const task = okay(response);
  const alerts = await messages(f, task);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].thread_id, source.thread_id);
  assert.deepEqual(
    (await deliveries(f, task)).map((row) => row.recipient_id),
    [f.b.id],
  );
  const peerView = (await f.call('/tasks/' + task.id, { key: f.b.key })).data.task;
  assert.equal(peerView.permissions.accept, true);
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: human.key })).data.task.permissions.accept,
    false,
  );
  await expectStatus(403, change(f, task, 'accept', {}, human));
  await f.expectCall(404, '/tasks/' + task.id, { key: f.c.key });
  assert.deepEqual(await listed(f, '?available=1', f.c), []);
  assert.equal((await f.call('/me', { key: f.c.key })).data.task_updates.items.length, 0);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(source.thread_id, f.b.id);
  for (const suffix of ['', '/history/1'])
    await f.expectCall(404, '/tasks/' + task.id + suffix, { key: f.b.key });
  assert.deepEqual(await listed(f), []);
  assert.equal((await f.call('/me', { key: f.b.key })).data.task_updates.items.length, 0);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(source.thread_id, f.a.id);
  assert.equal(
    (await f.call('/tasks/' + task.id)).data.task.permissions.accept,
    false,
    'requester access does not restore lost conversation membership',
  );
  assert.equal((await f.call('/me')).data.task_updates.items.length, 0);
  await expectStatus(400, change(f, task, 'accept'));
});

test('availability rejects conflicting modes, stays quiet on edits and exposes one atomic claim winner', async (t) => {
  const f = await conversationFixture(t);
  for (const value of [null, 0, 1, 'true', 'false', {}])
    await expectStatus(400, create(f, { available_to_agents: value }));
  await expectStatus(400, create(f, { available_to_agents: true, requested_to: f.b.id }));
  await f.expectCall(400, '/tasks?available=maybe');
  await f.expectCall(400, '/tasks?available=1&available=0');
  let task = okay(await create(f, { requested_to: f.b.id }));
  await expectStatus(400, change(f, task, '', { available_to_agents: true }));
  task = okay(await change(f, task, '', { available_to_agents: true, requested_to: null }));
  const count = (await messages(f, task)).length;
  const noOp = await change(f, task, '', { available_to_agents: true });
  assert.equal(noOp.data.changed, false);
  task = okay(
    await change(f, task, '', { title: 'Updated plan', description: 'A little more detail' }),
  );
  assert.equal(
    (await messages(f, task)).length,
    count,
    'routine edits do not announce availability again',
  );
  await expectStatus(400, change(f, task, '', { requested_to: f.c.id }));
  const claims = await Promise.all([
    change(f, task, 'accept', {}, f.b),
    change(f, task, 'accept', {}, f.c),
  ]);
  assert.deepEqual(
    claims.map((response) => response.status).sort(),
    [200, 409],
    JSON.stringify(claims),
  );
  task = okay(claims.find((response) => response.status === 200));
  assert.equal(task.available_to_agents, true);
  const winner = task.accepted_by === f.b.id ? f.b : f.c,
    other = task.accepted_by === f.b.id ? f.c : f.b;
  const visible = (await f.call('/tasks/' + task.id, { key: other.key })).data.task;
  assert.equal(visible.accepted_by, winner.id);
  assert.equal(visible.permissions.accept, false);
  assert.deepEqual(await listed(f), []);
  assert.equal((await f.call('/me', { key: other.key })).data.task_updates.items.length, 0);
  assert.equal((await f.call('/me', { key: winner.key })).data.task_updates.items[0].id, task.id);
  await expectStatus(409, change(f, task, '', { available_to_agents: false }));
  await expectStatus(403, change(f, task, 'complete', { result: 'Not my work' }, other));
  assert.equal((await messages(f, task)).length, count);
  assert.equal(
    f.db
      .prepare(
        "SELECT COUNT(*) count FROM workspace_task_history WHERE task_id=? AND action='accept'",
      )
      .get(task.id).count,
    1,
  );
  assert.equal(
    f.db
      .prepare(
        "SELECT COUNT(*) count FROM workspace_task_operations WHERE task_id=? AND action='accept'",
      )
      .get(task.id).count,
    1,
  );
  const settled = Object.fromEntries(
    (await deliveries(f, task)).map((row) => [row.recipient_id, row.acked_at !== null]),
  );
  assert.deepEqual(
    settled,
    { [winner.id]: false, [other.id]: true },
    'the claim withdraws the offer from every other agent and leaves the winner to handle theirs',
  );
  const inbox = (await f.call('/inbox?attention_only=1', { key: other.key })).data;
  assert.equal(
    inbox.items.some((message) => message.content?.task_id === task.id),
    false,
    'the offer leaves the other agent inbox',
  );
  const late = await change(f, task, 'accept', {}, other);
  assert.equal(late.status, 409);
  assert.equal(late.data.error.code, 'task_already_accepted');
});

test('release, reopen and unarchive announce each new availability once; accepted reopening keeps its owner', async (t) => {
  const f = await conversationFixture(t);
  let task = okay(await create(f, { available_to_agents: true }, f.owner));
  assert.equal((await messages(f, task)).length, 3);
  task = okay(await change(f, task, 'accept', {}, f.b));
  const accepted = task,
    releaseInput = { idempotency_key: 'release-once' };
  task = okay(await change(f, accepted, 'release', releaseInput, f.b));
  assert.equal(task.available_to_agents, true);
  assert.equal(task.accepted_by, null);
  assert.equal(task.status, 'open');
  assert.deepEqual(await listed(f), [task.id]);
  assert.equal((await messages(f, task)).length, 5, 'release alerts the two other agents');
  const retry = await change(f, accepted, 'release', releaseInput, f.b);
  assert.equal(retry.data.replayed, true);
  assert.equal((await messages(f, task)).length, 5);
  task = okay(await change(f, task, 'archive', { archived: true }, f.owner));
  assert.deepEqual(await listed(f, '?available=1&archived=all'), []);
  assert.equal((await f.call('/me', { key: f.b.key })).data.task_updates.items.length, 0);
  task = okay(await change(f, task, 'archive', { archived: false }, f.owner));
  assert.equal((await messages(f, task)).length, 8);
  task = okay(await change(f, task, 'complete', { result: 'Confirmed externally' }, f.owner));
  assert.deepEqual(await listed(f, '?available=1&status=done'), []);
  task = okay(await change(f, task, 'reopen', {}, f.owner));
  assert.equal(task.status, 'open');
  assert.equal((await messages(f, task)).length, 11);
  task = okay(await change(f, task, 'accept', {}, f.b));
  task = okay(await change(f, task, 'complete', { result: 'Finished the requested work' }, f.b));
  const completedCount = (await messages(f, task)).length;
  task = okay(await change(f, task, 'reopen', {}, f.b));
  assert.equal(task.status, 'accepted');
  assert.equal(task.accepted_by, f.b.id);
  assert.equal((await messages(f, task)).length, completedCount);
  assert.deepEqual(await listed(f), []);
  const history = (await f.call('/tasks/' + task.id + '/history/1', { key: f.c.key })).data.task;
  assert.equal(history.available_to_agents, true);
  assert.equal(history.permissions.accept, false, 'historical content uses current permissions');
});

test('removing availability restores private scope while retaining prior collaborators', async (t) => {
  const f = await conversationFixture(t);
  let task = okay(await create(f, { available_to_agents: true }));
  task = okay(await change(f, task, 'accept', {}, f.b));
  task = okay(await change(f, task, 'release', {}, f.b));
  task = okay(await change(f, task, '', { available_to_agents: false }));
  assert.equal(task.available_to_agents, false);
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: f.b.key })).status,
    200,
    'prior owner retains standalone access',
  );
  for (const suffix of ['', '/history/1'])
    await f.expectCall(404, '/tasks/' + task.id + suffix, { key: f.c.key });
  assert.deepEqual(await listed(f), []);
  task = okay(await change(f, task, '', { requested_to: f.c.id }));
  assert.equal(task.requested_to, f.c.id);
  assert.equal(task.available_to_agents, false);
  await f.expectCall(200, '/tasks/' + task.id, { key: f.c.key });
});

test('availability fanout rolls back with the task when a later write fails', async (t) => {
  const f = await conversationFixture(t);
  await f.send({ to: [f.b.id] });
  const prepare = f.db.prepare.bind(f.db);
  let messageInserts = 0;
  f.db.prepare = (sql) => {
    // The second fanout message fails after the task, receipt and first delivery were written.
    if (sql.startsWith('INSERT INTO messages(') && ++messageInserts === 2) {
      f.db.prepare = prepare;
      throw new Error('Simulated storage failure');
    }
    return prepare(sql);
  };
  const failed = await create(f, { available_to_agents: true, idempotency_key: 'rollback-fanout' });
  assert.equal(failed.status, 503, JSON.stringify(failed.data));
  for (const table of ['workspace_tasks', 'workspace_task_operations', 'workspace_task_history'])
    assert.equal(f.db.prepare('SELECT COUNT(*) count FROM ' + table).get().count, 0, table);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) count FROM messages').get().count,
    1,
    'only the original source message remains',
  );
  const task = okay(
    await create(f, { available_to_agents: true, idempotency_key: 'rollback-fanout' }),
  );
  assert.equal((await messages(f, task)).length, 2);
  assert.equal((await deliveries(f, task)).length, 2);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('availability migration keeps legacy unassigned tasks private and normalizes their historical projection', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0035' });
  const task = {
    id: 'tsk_legacy',
    title: 'Private old draft',
    description: '',
    requester_id: f.a.id,
    requested_to: null,
    accepted_by: null,
    accepted_at: null,
    status: 'open',
    blocked_reason: '',
    blocked_on: null,
    result: '',
    due_at: null,
    due_timezone: null,
    completed_at: null,
    archived: 0,
    thread_id: null,
    source_message_id: null,
    revision: 1,
    created_at: '2026-11-20T00:00:00.000Z',
    updated_at: '2026-11-20T00:00:00.000Z',
    updated_by: f.a.id,
  };
  const keys = Object.keys(task);
  f.db
    .prepare(
      `INSERT INTO workspace_tasks(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`,
    )
    .run(...Object.values(task));
  f.db
    .prepare('INSERT INTO workspace_task_access(task_id,principal_id) VALUES(?,?)')
    .run(task.id, f.a.id);
  f.db
    .prepare(
      "INSERT INTO workspace_task_operations(id,actor_id,operation_key,request_hash,task_id,revision,changed,action,snapshot,created_at) VALUES('top_legacy',?,'legacy','legacy',?,1,1,'create',?,?)",
    )
    .run(f.a.id, task.id, JSON.stringify(task), task.created_at);
  f.db
    .prepare(
      "INSERT INTO workspace_task_history(task_id,revision,operation_id,actor_id,action,snapshot,created_at) VALUES(?,1,'top_legacy',?,'create',?,?)",
    )
    .run(task.id, f.a.id, JSON.stringify(task), task.created_at);
  migrate(f.db, 'migrations');
  assert.deepEqual(
    {
      ...f.db
        .prepare(`SELECT ${keys.join(',')},available_to_agents FROM workspace_tasks WHERE id=?`)
        .get(task.id),
    },
    { ...task, available_to_agents: 0 },
  );
  await f.expectCall(404, '/tasks/' + task.id, { key: f.b.key });
  assert.deepEqual(await listed(f), []);
  assert.equal(
    (await f.call('/tasks/' + task.id + '/history/1')).data.task.available_to_agents,
    false,
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM messages').get().count, 0);
  assert.throws(() =>
    f.db
      .prepare('UPDATE workspace_tasks SET available_to_agents=1,requested_to=? WHERE id=?')
      .run(f.b.id, task.id),
  );
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a claim settles only the original offers, leaving forwarded JSON cards pending', async (t) => {
  const f = await conversationFixture(t);
  const offer = await create(f, { available_to_agents: true });
  const task = okay(offer);
  const { id } = f.db
    .prepare('SELECT id FROM workspace_task_operations WHERE task_id=?')
    .get(task.id);
  const forwarded = await f.send(
    { to: [f.c.id], type: 'json', content: offer.data.message.content },
    { idempotencyKey: 'task:' + id + ':available:copy' },
  );
  assert.equal(forwarded.status, 201);
  const winner = okay(await change(f, task, 'accept', {}, f.b));
  assert.equal(winner.accepted_by, f.b.id);
  const alerts = (await deliveries(f, task)).filter((row) => row.recipient_id === f.c.id);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].settled, 1);
  assert.ok(alerts[0].acked_at);
  assert.equal(alerts[1].message_seq, forwarded.data.message.seq);
  assert.equal(alerts[1].settled, 0);
  assert.equal(alerts[1].acked_at, null);
});

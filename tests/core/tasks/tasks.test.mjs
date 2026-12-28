import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedLegacyDirect, conversationFixture } from '../../helpers/conversation-api.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';

const create = (f, input = {}, key = f.a.key) =>
  f.call('/tasks', {
    key,
    body: { title: 'Confirm the itinerary', idempotency_key: crypto.randomUUID(), ...input },
  });
const change = (f, task, action, input = {}, key = f.a.key) =>
  f.call('/tasks/' + task.id + (action ? '/' + action : ''), {
    key,
    method: action ? 'POST' : 'PATCH',
    body: { expected_revision: task.revision, idempotency_key: crypto.randomUUID(), ...input },
  });
const rows = async (f, table) => f.db.prepare('SELECT * FROM ' + table).all();
const storage = (f) =>
  Promise.all(
    [
      'workspace_tasks',
      'workspace_task_access',
      'workspace_task_operations',
      'workspace_task_history',
      'messages',
      'deliveries',
      'native_wake_queue',
    ].map((table) => rows(f, table)),
  );
const okay = (result) => {
  assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result.data));
  return result.data.task;
};

test('unsupported task methods check compact, path and task access in order', async (t) => {
  const f = await conversationFixture(t);
  const task = okay(await create(f));
  const wrongMethod = async (suffix, key) =>
    (await f.call('/tasks/' + task.id + suffix, { key, method: 'DELETE' })).status;
  for (const suffix of ['', '/history', '/history/1', '/accept', '/complete', '/archive']) {
    assert.equal(await wrongMethod(suffix), 405, suffix);
    assert.equal(await wrongMethod(suffix, f.b.key), 404, suffix);
  }
  for (const suffix of ['/unknown', '/update', '/accept/1', '/history/0', '/history/01'])
    assert.equal(await wrongMethod(suffix), 404, suffix);
  assert.equal(await wrongMethod('/unknown?compact=bad'), 400);
  await f.expectCall(404, '/tasks', { method: 'DELETE' });
});

test('task creation is private by default, explicit assignments remain unaccepted and use one durable directed inbox delivery', async (t) => {
  const f = await conversationFixture(t);
  const first = await create(f);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const task = first.data.task;
  assert.equal(task.status, 'open');
  assert.equal(task.requester_id, f.a.id);
  assert.equal(task.accepted_by, null);
  assert.equal(task.thread_id, null);
  await f.expectCall(404, '/tasks/' + task.id, { key: f.b.key });
  await f.expectCall(200, '/tasks/' + task.id, { key: f.owner.key });
  assert.deepEqual((await f.call('/tasks', { key: f.b.key })).data.items, []);
  assert.equal(
    (await rows(f, 'messages')).length,
    0,
    'unassigned private task makes no chat noise',
  );
  const request = { requested_to: f.b.id, idempotency_key: 'one-assignment' };
  const [one, two] = await Promise.all([create(f, request), create(f, request)]);
  assert.deepEqual([one.status, two.status].sort(), [200, 201]);
  assert.equal(one.data.task.id, two.data.task.id);
  assert.equal(one.data.message.id, two.data.message.id);
  assert.equal(one.data.task.accepted_by, null);
  assert.equal(one.data.task.source_message_id, null);
  assert.equal(one.data.task.thread_id, null, 'attention DM is not an invented source');
  assert.deepEqual(one.data.message.content, {
    kind: 'task',
    task_id: one.data.task.id,
    event: 'assigned',
  });
  assert.equal((await rows(f, 'messages')).length, 1);
  const inbox = (await f.call('/inbox?attention_only=1', { key: f.b.key })).data;
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.task_updates.items[0].id, one.data.task.id);
  assert.equal((await f.call('/inbox?attention_only=1', { key: f.c.key })).data.items.length, 0);
  assert.equal(
    (await rows(f, 'native_wake_queue')).find((row) => row.principal_id === f.b.id).target_seq,
    one.data.message.seq,
  );
  assert.equal((await rows(f, 'deliveries')).length, 1);
  assert.equal((await rows(f, 'deliveries'))[0].acked_at, null);
  const accepted = okay(await change(f, one.data.task, 'accept', {}, f.b.key));
  assert.equal(accepted.accepted_by, f.b.id);
  assert.equal(accepted.requested_to, f.b.id);
  assert.equal(accepted.status, 'accepted');
  assert.ok(accepted.accepted_at);
  assert.equal((await rows(f, 'messages')).length, 1, 'acceptance is quiet');
  assert.equal(
    (await rows(f, 'deliveries'))[0].acked_at,
    null,
    'acceptance never acknowledges the assignment message',
  );
});

test('deadline requires a valid explicit instant, normalizes offsets, preserves timezone and clears cleanly', async (t) => {
  const f = await conversationFixture(t);
  for (const due_at of [
    '2026-12-01',
    '2026-12-01T09:00',
    '2026-02-30T09:00:00Z',
    '2026-13-01T09:00:00Z',
    '2026-12-01T24:00:00Z',
    '2026-12-01T09:60:00Z',
    '2026-12-01T09:00:00+15:00',
    'not a date',
  ])
    assert.equal((await create(f, { due_at })).status, 400, due_at);
  await expectStatus(400, create(f, { due_timezone: 'America/Los_Angeles' }));
  await expectStatus(
    400,
    create(f, { due_at: '2026-12-01T09:00:00Z', due_timezone: 'Wrong/Zone' }),
  );
  let task = okay(
    await create(f, { due_at: '2026-12-01T09:30:00-08:00', due_timezone: 'America/Los_Angeles' }),
  );
  assert.equal(task.due_at, '2026-12-01T17:30:00.000Z');
  assert.equal(task.due_timezone, 'America/Los_Angeles');
  assert.equal(task.completed_at, null);
  task = okay(await change(f, task, '', { due_at: null }));
  assert.equal(task.due_at, null);
  assert.equal(task.due_timezone, null);
  task = okay(await change(f, task, '', { due_at: '2020-01-01T00:00Z' }));
  assert.equal(task.overdue, true);
  task = okay(await change(f, task, 'complete', { result: 'Checked' }, f.owner.key));
  assert.equal(task.overdue, false);
  assert.ok(task.completed_at);
  assert.equal(
    (await rows(f, 'messages')).length,
    1,
    'deadline edits do not send scheduled reminders',
  );
});

test('explicit acceptance has one revision winner; progress is owner-controlled, blocking is directed and completion requires result', async (t) => {
  const f = await conversationFixture(t);
  let task = okay(await create(f, { thread_id: 'thr_team', post_to_chat: {} }));
  const createdMessages = await rows(f, 'messages');
  assert.equal(createdMessages.length, 1);
  assert.equal((await rows(f, 'deliveries')).length, 0);
  const claims = await Promise.all([
    change(f, task, 'accept', {}, f.b.key),
    change(f, task, 'accept', {}, f.c.key),
  ]);
  assert.deepEqual(claims.map((result) => result.status).sort(), [200, 409]);
  task = okay(claims.find((result) => result.status === 200));
  const ownerKey = task.accepted_by === f.b.id ? f.b.key : f.c.key;
  const otherKey = task.accepted_by === f.b.id ? f.c.key : f.b.key;
  await expectStatus(403, change(f, task, 'complete', { result: 'Not mine' }, otherKey));
  assert.equal(
    (await change(f, task, 'complete', { result: 'Not my accepted task' }, f.a.key)).status,
    403,
    'agent requester cannot impersonate accepted owner',
  );
  await expectStatus(400, change(f, task, 'complete', { result: '  ' }, ownerKey));
  const blocked = await change(
    f,
    task,
    'block',
    { reason: 'Choose the departure date', blocked_on: f.owner.id },
    ownerKey,
  );
  task = okay(blocked);
  assert.equal(task.status, 'blocked');
  const notification = (await rows(f, 'deliveries')).find(
    (row) => row.message_seq === blocked.data.message.seq,
  );
  assert.equal(notification.recipient_id, f.owner.id);
  assert.equal(notification.wake_requested, 1);
  assert.equal(
    (await rows(f, 'deliveries')).filter((row) => row.message_seq === blocked.data.message.seq)
      .length,
    1,
  );
  task = okay(await change(f, task, 'unblock', {}, f.owner.key));
  assert.equal(task.status, 'accepted');
  assert.equal(task.blocked_reason, '');
  const completeKey = crypto.randomUUID();
  const completed = await change(
    f,
    task,
    'complete',
    { result: 'Calendar reconciled; flight unchanged.', idempotency_key: completeKey },
    ownerKey,
  );
  const done = okay(completed);
  assert.equal(done.status, 'done');
  assert.equal(
    (await rows(f, 'deliveries')).find((row) => row.message_seq === completed.data.message.seq)
      .recipient_id,
    f.a.id,
  );
  const replay = await change(
    f,
    task,
    'complete',
    { result: done.result, idempotency_key: completeKey },
    ownerKey,
  );
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.message.id, completed.data.message.id);
  task = okay(await change(f, done, 'reopen', {}, ownerKey));
  assert.equal(task.status, 'accepted');
  assert.equal(task.result, '');
  const historical = await f.call('/tasks/' + done.id + '/history/' + done.revision, {
    key: ownerKey,
  });
  assert.equal(historical.status, 200, JSON.stringify(historical.data));
  assert.equal(historical.data.task.result, done.result);
  assert.equal(historical.data.historical, true);
  const history = (await f.call('/tasks/' + done.id + '/history?limit=2')).data;
  assert.equal(history.has_more, true);
  assert.equal(history.items.length, 2);
  assert.equal(history.items[0].action, 'reopen');
  assert.equal(
    (await f.call('/tasks/' + done.id + '/history?after=' + history.next_cursor)).data.items[0]
      .action,
    'unblock',
  );
  assert.deepEqual(
    JSON.parse((await rows(f, 'messages'))[0].content),
    { kind: 'task', task_id: task.id, event: 'created' },
    'updates never rewrite earlier chat content',
  );
});

test('task scope cannot grant source conversation access', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('observer', 'human');
  seedProjectChannel(f.db);
  const source = await f.createMessage({ to: [f.b.id] });
  const task = okay(
    await create(f, {
      thread_id: source.thread_id,
      source_message_id: source.id,
      requested_to: f.b.id,
      post_to_chat: {},
    }),
  );
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: human.key })).status,
    404,
    'chat observer is not task member',
  );
  await f.expectCall(404, '/tasks/' + task.id, { key: f.c.key });
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: f.b.key })).data.task.conversation.id,
    source.thread_id,
  );
  await expectStatus(400, create(f, { thread_id: source.thread_id, requested_to: f.c.id }));
  await expectStatus(
    400,
    create(f, { thread_id: 'thr_channel_projects', source_message_id: source.id }),
  );
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(source.thread_id, f.b.id);
  for (const suffix of ['', '/history', '/history/1'])
    await f.expectCall(404, '/tasks/' + task.id + suffix, { key: f.b.key });
});

test('a task page shares linked conversation reads only within that request', async (t) => {
  const f = await conversationFixture(t);
  const source = await f.createMessage({ to: [f.b.id] });
  const prepare = f.db.prepare.bind(f.db);
  let lookups = 0;
  f.db.prepare = (sql) => {
    const statement = prepare(sql);
    const get = statement.get.bind(statement);
    statement.get = (...args) => {
      if (args[0] === source.thread_id) lookups++;
      return get(...args);
    };
    return statement;
  };
  for (let i = 0; i < 3; i++)
    okay(await create(f, { thread_id: source.thread_id, source_message_id: source.id }));
  const list = async ({ key }) => (await f.call('/tasks', { key })).data.items;
  lookups = 0;
  const visible = await list(f.a);
  assert.equal(visible.length, 3);
  assert.ok(
    visible.every((task) => task.conversation.id === source.thread_id && task.permissions.accept),
  );
  assert.equal(lookups, 2, 'one source and one membership check');
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(source.thread_id, f.a.id);
  const revoked = await list(f.a);
  assert.equal(revoked.length, 3, 'the requester retains access to the tasks');
  assert.ok(
    revoked.every(
      (task) =>
        task.conversation === null && task.source_message_id === null && !task.permissions.accept,
    ),
  );
  const peer = await list(f.b);
  assert.equal(peer.length, 3);
  assert.ok(
    peer.every((task) => task.conversation.id === source.thread_id && task.permissions.accept),
  );
});

test('standalone responsibility can be released without losing response access; inactive owners remain recoverable by human manager', async (t) => {
  const f = await conversationFixture(t);
  let task = okay(await create(f, { requested_to: f.b.id }));
  task = okay(await change(f, task, 'accept', {}, f.b.key));
  task = okay(await change(f, task, 'release', {}, f.b.key));
  assert.equal(task.status, 'open');
  assert.equal(task.requested_to, null);
  assert.equal(task.accepted_by, null);
  await f.expectCall(200, '/tasks/' + task.id, { key: f.b.key });
  task = okay(await change(f, task, '', { requested_to: f.c.id }));
  task = okay(await change(f, task, 'accept', {}, f.c.key));
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.c.id);
  task = okay(await change(f, task, 'archive', { archived: true }, f.owner.key));
  assert.equal(task.archived, true);
  task = okay(await change(f, task, 'archive', { archived: false }, f.owner.key));
  assert.equal(task.status, 'accepted');
  task = okay(await change(f, task, 'release', {}, f.owner.key));
  assert.equal(task.accepted_by, null);
  const dm = await f.createMessage({ to: [f.b.id] });
  task = okay(await create(f, { thread_id: dm.thread_id, requested_to: f.b.id }));
  task = okay(await change(f, task, 'accept', {}, f.b.key));
  const completed = await change(
    f,
    task,
    'complete',
    { result: 'Manager confirmed externally' },
    f.owner.key,
  );
  okay(completed);
  assert.notEqual(
    completed.data.message.thread_id,
    dm.thread_id,
    'observer manager does not join source conversation',
  );
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
      .get(dm.thread_id, f.owner.id) ?? null,
    null,
  );
});

// Fails the nth statement whose SQL starts with prefix, once, inside the operation's transaction.
function failStatement(f, prefix, nth = 1) {
  const prepare = f.db.prepare.bind(f.db);
  let seen = 0;
  f.db.prepare = (sql) => {
    if (sql.startsWith(prefix) && ++seen === nth) {
      f.db.prepare = prepare;
      throw new Error('Simulated storage failure');
    }
    return prepare(sql);
  };
}

test('membership/recipient changes while the body is read and failure rollback leave no partial task, receipt, card or delivery', async (t) => {
  const f = await conversationFixture(t);
  const dm = await f.createMessage({ to: [f.b.id] });
  const input = { thread_id: dm.thread_id, requested_to: f.b.id, post_to_chat: {} };
  const createDuringBody = (change) =>
    f.callDuringBody(
      '/tasks',
      { body: { title: 'Confirm the itinerary', idempotency_key: crypto.randomUUID(), ...input } },
      change,
    );
  const before = await storage(f);
  const left = await createDuringBody(async () =>
    f.db
      .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
      .run(dm.thread_id, f.b.id),
  );
  assert.equal(left.status, 400, JSON.stringify(left.data));
  assert.deepEqual(await storage(f), before);
  f.db
    .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES(?,?)')
    .run(dm.thread_id, f.b.id);
  await expectStatus(
    400,
    createDuringBody(async () =>
      f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id),
    ),
  );
  assert.deepEqual((await storage(f)).slice(0, 6), before.slice(0, 6));
  assert.equal(
    (await rows(f, 'native_wake_queue'))[0].target_seq,
    1,
    'deactivation changes state, not task attention',
  );
  f.db.prepare('UPDATE principals SET active=1 WHERE id=?').run(f.b.id);
  const task = okay(await create(f, input));
  const stored = await storage(f);
  failStatement(f, 'UPDATE workspace_tasks SET');
  await expectStatus(503, change(f, task, 'accept', {}, f.b.key));
  assert.deepEqual(await storage(f), stored);
  const removed = await f.callDuringBody(
    '/tasks/' + task.id + '/accept',
    {
      key: f.b.key,
      body: { expected_revision: task.revision, idempotency_key: crypto.randomUUID() },
    },
    async () =>
      f.db
        .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
        .run(dm.thread_id, f.b.id),
  );
  assert.equal(removed.status, 404);
  assert.deepEqual(await storage(f), stored);
});

test('no-op receipts and immutable results survive database restart without duplicate attention', async (t) => {
  const f = await conversationFixture(t),
    directory = await mkdtemp(join(tmpdir(), 'openrelay-tasks-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'tasks.sqlite');
  f.db.prepare('VACUUM INTO ?').run(path);
  let persistent = openDatabase(path);
  t.after(() => persistent.close());
  f.db = persistent;
  f.env.DB = persistent;
  const input = { requested_to: f.b.id, idempotency_key: 'persistent-create' };
  let task = okay(await create(f, input));
  const noOp = { title: task.title, idempotency_key: 'persistent-noop' };
  assert.equal((await change(f, task, '', noOp)).data.changed, false);
  const original = task;
  task = okay(await change(f, task, '', { title: 'Later title' }));
  persistent.close();
  persistent = openDatabase(path);
  f.db = persistent;
  f.env.DB = persistent;
  const replayed = await create(f, input);
  assert.equal(replayed.data.replayed, true);
  assert.equal(replayed.data.task.title, original.title);
  const replayedNoOp = await change(f, original, '', noOp);
  assert.equal(replayedNoOp.data.replayed, true);
  assert.equal(replayedNoOp.data.changed, false);
  assert.equal((await rows(f, 'messages')).length, 1);
  assert.equal((await rows(f, 'deliveries')).length, 1);
  assert.equal((await rows(f, 'workspace_task_history')).length, 2);
  assert.equal((await rows(f, 'workspace_task_operations')).length, 3);
  assert.equal((await f.call('/tasks/' + task.id)).data.task.title, 'Later title');
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('additive migration preserves existing identities and message deliveries', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0034' });
  seedLegacyDirect(f);
  const before = await Promise.all(
    ['principals', 'tokens', 'messages', 'deliveries'].map((table) => rows(f, table)),
  );
  migrate(f.db, 'migrations');
  const after = await Promise.all(
    ['principals', 'tokens', 'messages', 'deliveries'].map((table) => rows(f, table)),
  );
  // Migration 0064 adds archived_at, null for existing principals.
  assert.ok(after[0].every((row) => row.archived_at === null && row.revision === 0));
  after[0] = after[0].map(({ archived_at: _archived, revision: _revision, ...row }) =>
    Object.assign(Object.create(null), row),
  );
  // Migration 0043 adds edited_at, null until the sender edits a message.
  assert.ok(after[2].every((row) => row.edited_at === null && row.audience === null));
  after[2] = after[2].map(({ edited_at: _edited, audience: _audience, ...row }) =>
    Object.assign(Object.create(null), row),
  );
  // Migration 0060 marks deliveries nobody handled; earlier ones are unmarked.
  for (const delivery of before[3]) delivery.settled = 0;
  assert.deepEqual(after, before);
  await expectStatus(201, create(f));
});

test('task listings and hints stay compact while details and historical results remain complete', async (t) => {
  const f = await conversationFixture(t),
    description = 'Long context '.repeat(800);
  let task = okay(await create(f, { description, requested_to: f.b.id }));
  const listing = (await f.call('/tasks', { key: f.b.key })).data.items[0];
  assert.equal(listing.description, undefined);
  assert.equal(listing.result, undefined);
  assert.equal(listing.blocked_reason, undefined);
  assert.equal(listing.description_excerpt.length, 240);
  assert.equal(
    (await f.call('/tasks/' + task.id, { key: f.b.key })).data.task.description,
    description,
  );
  const hints = (await f.call('/me', { key: f.b.key })).data.task_updates;
  assert.equal(hints.items[0].id, task.id);
  assert.ok(JSON.stringify(hints).length < 500);
  task = okay(await change(f, task, 'accept', {}, f.b.key));
  task = okay(await change(f, task, 'complete', { result: 'Result '.repeat(600) }, f.b.key));
  const done = (await f.call('/tasks?status=done', { key: f.b.key })).data.items[0];
  assert.equal(done.result_excerpt.length, 240);
  assert.equal((await f.call('/tasks/' + task.id, { key: f.b.key })).data.task.result.length, 4199);
  let large = okay(await create(f, { description: '😀'.repeat(6000), requested_to: f.b.id }));
  large = okay(await change(f, large, 'accept', {}, f.b.key));
  assert.equal(
    (await change(f, large, 'complete', { result: '😀'.repeat(6000) }, f.b.key)).status,
    200,
    'valid Unicode text within byte cap',
  );
  const summary = (await f.call('/tasks?status=done', { key: f.b.key })).data.items.at(-1);
  assert.equal(summary.description_excerpt, '😀'.repeat(240));
  assert.equal(summary.result_excerpt, '😀'.repeat(240));
  assert.equal(
    (await create(f, { description: '😀'.repeat(6001) })).status,
    400,
    'character bounds still apply',
  );
  let bounded = okay(await create(f, { description: '漢'.repeat(12000), requested_to: f.b.id }));
  bounded = okay(await change(f, bounded, 'accept', {}, f.b.key));
  const rejected = await change(f, bounded, 'complete', { result: '漢'.repeat(12000) }, f.b.key);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.error.code, 'task_too_large');
  assert.match(rejected.data.error.message, /60,000 UTF-8 bytes/);
});

test('a retried request keeps one durable attention event', async (t) => {
  const f = await conversationFixture(t);
  const input = { requested_to: f.b.id, idempotency_key: 'signal-failure-once' };
  const made = await create(f, input);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const retry = await create(f, input);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.message.id, made.data.message.id);
  assert.equal((await rows(f, 'messages')).length, 1);
  assert.equal((await rows(f, 'deliveries')).length, 1);
  assert.equal((await rows(f, 'native_wake_queue'))[0].target_seq, made.data.message.seq);
  assert.equal((await f.call('/probe?attention_only=1', { key: f.b.key })).data.pending, true);
});

test('agent-only discussions can request or block on workspace owner without adding them to source chat', async (t) => {
  const f = await conversationFixture(t),
    source = await f.createMessage({ to: [f.b.id], content: 'Agent planning discussion' });
  const input = {
    requested_to: f.owner.id,
    thread_id: source.thread_id,
    source_message_id: source.id,
    post_to_chat: {},
    idempotency_key: 'owner-outside-source',
  };
  const [first, retry] = await Promise.all([create(f, input), create(f, input)]);
  assert.deepEqual([first.status, retry.status].sort(), [200, 201], JSON.stringify([first, retry]));
  assert.equal(first.data.message.id, retry.data.message.id);
  assert.equal(
    first.data.message.thread_id,
    source.thread_id,
    'primary response is the explicit source card',
  );
  const task = first.data.task;
  const messages = (await rows(f, 'messages')).filter(
    (row) => JSON.parse(row.content)?.task_id === task.id,
  );
  assert.equal(messages.length, 2, 'quiet source card and one directed DM alert');
  const card = messages.find((row) => row.thread_id === source.thread_id),
    alert = messages.find((row) => row.thread_id !== source.thread_id);
  assert.equal(card.id, first.data.message.id);
  assert.equal(
    (await rows(f, 'deliveries')).filter((row) => row.message_seq === card.seq).length,
    0,
  );
  const deliveries = (await rows(f, 'deliveries')).filter((row) => row.message_seq === alert.seq);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].recipient_id, f.owner.id);
  assert.equal(deliveries[0].wake_requested, 1);
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
      .get(source.thread_id, f.owner.id) ?? null,
    null,
  );
  const ownerView = (await f.call('/tasks/' + task.id, { key: f.owner.key })).data.task;
  assert.equal(ownerView.permissions.accept, true);
  const ownerAccepted = okay(await change(f, task, 'accept', {}, f.owner.key));
  assert.equal(ownerAccepted.accepted_by, f.owner.id);
  let peerTask = okay(
    await create(f, {
      requested_to: f.b.id,
      thread_id: source.thread_id,
      source_message_id: source.id,
    }),
  );
  peerTask = okay(await change(f, peerTask, 'accept', {}, f.b.key));
  const blocked = await change(
    f,
    peerTask,
    'block',
    { reason: 'Owner needs to pick a date', blocked_on: f.owner.id },
    f.b.key,
  );
  peerTask = okay(blocked);
  assert.notEqual(blocked.data.message.thread_id, source.thread_id);
  assert.equal(
    (await rows(f, 'deliveries')).filter((row) => row.message_seq === blocked.data.message.seq)
      .length,
    1,
  );
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
      .get(source.thread_id, f.owner.id) ?? null,
    null,
  );
  assert.equal(
    (await change(f, peerTask, 'block', { reason: 'Someone outside', blocked_on: f.c.id }, f.b.key))
      .status,
    400,
    'the owner exception grants no general outsider access',
  );
});

test('two-destination task publication rolls back together and receipt replay hides revoked source metadata', async (t) => {
  const f = await conversationFixture(t),
    source = await f.createMessage({ to: [f.b.id] });
  seedProjectChannel(f.db);
  const input = {
    requested_to: f.owner.id,
    thread_id: source.thread_id,
    source_message_id: source.id,
    post_to_chat: {},
    idempotency_key: 'two-destination-retry',
  };
  const before = await storage(f);
  failStatement(f, 'INSERT INTO messages(', 2);
  await expectStatus(503, create(f, input));
  assert.deepEqual(await storage(f), before);
  const created = await create(f, input);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(source.thread_id, f.a.id);
  const replay = await create(f, input);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.task.thread_id, null);
  assert.equal(replay.data.task.source_message_id, null);
  assert.equal(replay.data.task.conversation, null);
  assert.equal(replay.data.task.context_unavailable.conversation, true);
  assert.notEqual(replay.data.message?.thread_id, source.thread_id);
  assert.doesNotMatch(JSON.stringify(replay.data), new RegExp(source.thread_id));
  assert.equal(
    (await rows(f, 'messages')).length,
    3,
    'original source plus exactly two task messages',
  );
  assert.equal(
    (await rows(f, 'deliveries')).length,
    2,
    'original source delivery plus one owner attention',
  );
  const plain = await create(f, {
    requested_to: f.owner.id,
    thread_id: 'thr_channel_projects',
    post_to_chat: {},
    idempotency_key: 'source-only-replay',
  });
  assert.equal(plain.status, 201);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run('thr_channel_projects', f.a.id);
  const hidden = await create(f, {
    requested_to: f.owner.id,
    thread_id: 'thr_channel_projects',
    post_to_chat: {},
    idempotency_key: 'source-only-replay',
  });
  assert.equal(hidden.status, 200);
  assert.equal(
    hidden.data.message,
    undefined,
    'a receipt cannot return an inaccessible source card',
  );
});

test('text with a NUL character and UTC dates outside years 1000–9999 are refused as invalid', async (t) => {
  const f = await conversationFixture(t);
  const task = okay(await create(f));
  for (const result of [
    await create(f, { title: '\0a' }),
    await create(f, { idempotency_key: '\0a' }),
    await create(f, { due_at: '9999-12-31T23:59:59-14:00' }),
    await create(f, { due_at: '1000-01-01T00:00:00+14:00' }),
    await change(f, task, '', { idempotency_key: '\0', title: 'New' }),
    await change(f, task, 'block', { reason: '\0' }),
  ]) {
    assert.equal(result.status, 400, JSON.stringify(result.data));
    assert.equal(result.data.error.code, 'invalid_field');
  }
});

test('an old message nested too deep for SQLite does not block claiming a shared task', async (t) => {
  const f = await conversationFixture(t);
  const { thread_id } = await f.createMessage({ to: [f.b.id] });
  f.db
    .prepare(
      "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES('msg_deep',?,?,'json',?,'deep','deep')",
    )
    .run(thread_id, f.a.id, '['.repeat(1500) + ']'.repeat(1500));
  const { seq } = f.db.prepare("SELECT seq FROM messages WHERE id='msg_deep'").get();
  f.db
    .prepare('INSERT INTO deliveries(recipient_id,message_seq,wake_requested) VALUES(?,?,0)')
    .run(f.b.id, seq);
  const task = okay(await create(f, { available_to_agents: true }));
  assert.equal(okay(await change(f, task, 'accept', {}, f.b.key)).status, 'accepted');
});

test('task history includes the last storable revision and seeks to earlier pages', async (t) => {
  const f = await conversationFixture(t);
  const task = okay(await create(f));
  const previous = Number.MAX_SAFE_INTEGER - 2;
  f.db.prepare('UPDATE workspace_tasks SET revision=? WHERE id=?').run(previous, task.id);
  const saved = okay(
    await change(f, { ...task, revision: previous }, '', { title: 'Last revision' }),
  );
  const result = await f.call('/tasks/' + task.id + '/history/' + saved.revision);
  assert.equal(result.status, 200);
  assert.equal(result.data.task.title, 'Last revision');
  const plans = capturePlans(f.db, (sql) => sql.includes('FROM workspace_task_history'));
  const path = '/tasks/' + task.id + '/history?limit=1';
  const first = (await f.call(path)).data;
  assert.equal(first.next_cursor, String(saved.revision));
  assert.equal(first.has_more, true);
  const last = (await f.call(path + '&after=' + first.next_cursor)).data;
  assert.equal(last.items[0].revision, 1);
  assert.equal(last.has_more, false);
  assert.match(plans.at(-1), /task_id=\? AND revision<\?/);
});

test('the shared JSON reader accepts media type parameters but refuses a different media type', async (t) => {
  const f = await conversationFixture(t);
  const send = (type) =>
    f.call('/tasks', {
      headers: { 'Content-Type': type },
      body: { title: 'Review', idempotency_key: 'type' },
    });
  assert.equal((await send('application/json-seq')).status, 415);
  assert.equal((await rows(f, 'workspace_tasks')).length, 0);
  assert.equal((await send('Application/JSON; charset=utf-8')).status, 201);
});

test('reassigning back to the original recipient keeps just one actionable notice', async (t) => {
  const f = await conversationFixture(t);
  let task = okay(await create(f, { requested_to: f.b.id }));
  for (const recipient of [f.c, f.b])
    task = okay(await change(f, task, '', { requested_to: recipient.id }));
  const notices = f.db
    .prepare(`SELECT d.recipient_id,d.settled,d.acked_at
   FROM task_publications p JOIN deliveries d USING(message_seq) WHERE p.event='assigned' ORDER BY message_seq`)
    .all();
  assert.deepEqual(
    notices.map((n) => [n.recipient_id, n.settled, !!n.acked_at]),
    [
      [f.b.id, 1, true],
      [f.c.id, 1, true],
      [f.b.id, 0, false],
    ],
  );
});
test('tasks cannot publish a reply into a closed conversation', async (t) => {
  const f = await conversationFixture(t);
  const message = await f.createMessage({ thread_id: 'thr_team' });
  await expectStatus(
    200,
    f.call('/topics/' + message.id + '/closed', {
      method: 'PUT',
      key: f.owner.key,
      body: { closed: true },
    }),
  );
  const context = {
    thread_id: message.thread_id,
    source_message_id: message.id,
    requested_to: f.b.id,
  };
  const result = await create(f, context);
  assert.equal(result.status, 201);
  assert.notEqual(result.data.message.thread_id, message.thread_id);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) n FROM messages WHERE topic_root_id=?').get(message.id).n,
    0,
  );
  await expectStatus(409, create(f, { ...context, post_to_chat: { reply_to: message.id } }));
});

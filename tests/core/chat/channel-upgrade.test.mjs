import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate } from '../../../server/sqlite.mjs';
import { conversationFixture, hash } from '../../helpers/conversation-api.mjs';

const priorId = 'thr_random';
const directory = async (f) => (await f.call('/channels')).data;
const instructions = ({ db }) =>
  db.prepare('SELECT * FROM coordination_revisions ORDER BY version').all();

async function existingWorkspace(t) {
  const f = await conversationFixture(t, { beforeMigration: '0072' });
  f.db.exec(`
    INSERT INTO threads (id,title,created_by,kind) VALUES ('thr_random','Random','owner','group');
    INSERT INTO thread_members (thread_id,principal_id) SELECT 'thr_random',id FROM principals;
  `);
  return f;
}

test('new workspaces enroll only Team and leave other channel names to the owner', async (t) => {
  const f = await conversationFixture(t);
  const { items, custom, errors } = await directory(f);
  assert.deepEqual(
    items.map((thread) => thread.id),
    ['thr_team'],
  );
  assert.equal(custom, undefined);
  assert.equal(errors, undefined);
  const [seed] = instructions(f);
  assert.equal(seed.hash, hash(seed.instructions));
  assert.doesNotMatch(seed.instructions, /#Random\b/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM thread_members').get().n, 4);
  await f.expectCall(404, '/threads/' + priorId);
  const created = await f.call('/channels', {
    key: f.owner.key,
    body: { title: 'Random', members: [f.a.id] },
    headers: { 'Idempotency-Key': 'optional-room' },
  });
  assert.equal(created.status, 201);
  const channel = created.data.thread;
  assert.notEqual(channel.id, priorId);
  assert.deepEqual(
    (await directory(f)).custom.map((t) => t.id),
    [channel.id],
  );
  assert.equal((await f.call('/channels', { key: f.b.key })).data.custom, undefined);
});

test('upgrading drops only the unused built-in, never edits claimed instructions or recreates it', async (t) => {
  const f = await existingWorkspace(t);
  const policy = instructions(f);
  migrate(f.db, 'migrations');
  assert.equal(f.db.prepare('SELECT 1 FROM threads WHERE id=?').get(priorId), undefined);
  await f.identity('later');
  assert.deepEqual(
    (await directory(f)).items.map((t) => t.id),
    ['thr_team'],
  );
  await f.expectCall(404, '/threads/' + priorId);
  assert.deepEqual(instructions(f), policy);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('upgrading retains populated groups by ID without enrolling future agents', async (t) => {
  const f = await existingWorkspace(t);
  const fields = { thread_id: priorId, content: 'Keep my shared notes' };
  const root = await f.createMessage(fields, { idempotencyKey: 'original' });
  await f.createMessage(
    { ...fields, content: 'And the reply', reply_to: root.id },
    { key: f.b.key },
  );
  await f.expectCall(200, '/messages/' + root.id, { key: f.c.key });
  const tables = [
    'messages',
    'thread_members',
    'deliveries',
    'message_reads',
    'native_wake_queue',
    'coordination_revisions',
  ];
  const records = () =>
    Object.fromEntries(
      tables.map((name) => [name, f.db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]),
    );
  const before = records();
  // Migration 0075 adds wake scheduling fields. A disconnected queue
  // has neither an earlier accepted batch nor a provider retry deadline.
  for (const row of before.native_wake_queue) {
    row.previous_accepted_seq = 0;
    row.retry_after = 0;
  }
  migrate(f.db, 'migrations');
  migrate(f.db, 'migrations');
  assert.deepEqual(records(), before);
  const later = await f.identity('later');
  const discovery = (await f.call('/channels', { key: later.key })).data;
  assert.deepEqual(
    discovery.items.map((t) => t.id),
    ['thr_team'],
  );
  assert.ok(discovery.items[0].members.some((m) => m.id === later.id));
  assert.equal(discovery.custom, undefined);
  await f.expectCall(404, '/messages/' + root.id, { key: later.key });
  const group = (await f.call('/threads/' + priorId + '?metadata_only=1', { key: f.a.key })).data
    .thread;
  assert.equal(group.kind, 'group');
  assert.equal(group.members.length, 4);
  const topics = await f.call('/threads/' + priorId + '/topics', { key: f.c.key });
  assert.equal(topics.data.items[0].id, root.id);
  assert.equal(topics.data.items[0].reply_count, 1);
  const retry = await f.send(fields, { idempotencyKey: 'original' });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.message.id, root.id);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('upgrading preserves a task link even in a conversation with no messages', async (t) => {
  const f = await existingWorkspace(t);
  const result = await f.call('/tasks', {
    body: { title: 'Preserve context', thread_id: priorId, idempotency_key: 'task-only' },
  });
  assert.equal(result.status, 201);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id=?').get(priorId).n,
    0,
  );
  migrate(f.db, 'migrations');
  const task = await f.call('/tasks/' + result.data.task.id);
  assert.equal(task.data.task.thread_id, priorId);
  await f.expectCall(200, '/threads/' + priorId + '?metadata_only=1');
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

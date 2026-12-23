import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const create = (
  f,
  title = 'Research',
  members = [f.a.id],
  key = crypto.randomUUID(),
  actor = f.owner,
) =>
  f.call('/channels', {
    key: actor.key,
    body: { title, members },
    headers: { 'Idempotency-Key': key },
  });
const remove = (f, thread, actor = f.owner) =>
  f.call('/channels/' + thread.id, {
    key: actor.key,
    method: 'DELETE',
    body: { title: thread.title, last_message_seq: thread.last_message_seq ?? null },
  });
const meta = async (f, id) =>
  (await f.call('/threads/' + id + '?metadata_only=1', { key: f.owner.key })).data.thread;
const rename = (f, id, title, actor = f.owner) =>
  f.call('/threads/' + id, { key: actor.key, method: 'PATCH', body: { title } });
const add = (f, id, members, actor = f.owner) =>
  f.call('/threads/' + id + '/members', { key: actor.key, body: { members } });
function ok(r) {
  assert.ok(r.status >= 200 && r.status < 300, JSON.stringify(r.data));
  return r.data;
}

test('owner channels reuse group conversations, scope agent access and retry a lost create response safely', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('human', 'human');
  for (const actor of [human, f.a])
    assert.equal((await create(f, 'No', [f.b.id], 'bad', actor)).status, 403);
  for (const name of ['', '   ', '#', 'A\nB', '\u200b', 'x'.repeat(65)])
    assert.equal((await create(f, name)).status, 400);
  for (const name of [' team ', 'RANDOM']) assert.equal((await create(f, name)).status, 409);
  const key = crypto.randomUUID(),
    created = ok(await create(f, ' Research ', [f.a.id], key));
  const { thread } = created;
  assert.equal(thread.title, 'Research');
  assert.equal(thread.kind, 'group');
  assert.equal(ok(await create(f, 'Research', [f.a.id], key)).thread.id, thread.id);
  assert.equal((await create(f, 'Research', [f.b.id], key)).status, 409);
  assert.equal((await create(f, 'research')).status, 409);
  assert.equal((await create(f, 'Other', ['invalid'])).status, 400);
  assert.equal((await f.call('/threads/' + thread.id, { key: f.b.key })).status, 404);
  const list = async (actor) => ok(await f.call('/channels', { key: actor.key }));
  assert.deepEqual(
    (await list(f.a)).items.map((i) => i.id),
    ['thr_team', 'thr_random'],
  );
  assert.deepEqual(
    (await list(f.a)).custom.map((i) => i.id),
    [thread.id],
  );
  assert.equal((await list(f.b)).custom, undefined);
  assert.equal((await list(human)).custom[0].title, 'Research');
  const message = ok(await f.send({ thread_id: thread.id }, { key: f.owner.key })).message;
  assert.equal((await add(f, thread.id, [f.b.id], f.a)).status, 403);
  assert.equal((await rename(f, thread.id, 'Stolen', f.a)).status, 403);
  assert.equal((await remove(f, thread, f.a)).status, 403);
  assert.equal((await remove(f, thread, human)).status, 403);
  assert.equal((await rename(f, thread.id, 'Team')).status, 409);
  ok(await rename(f, thread.id, 'Design'));
  ok(await add(f, thread.id, [f.b.id]));
  assert.equal((await list(f.b)).custom[0].title, 'Design');
  assert.equal(ok(await f.call('/threads/' + thread.id, { key: f.b.key })).items[0].id, message.id);
  assert.equal(ok(await f.call('/inbox', { key: f.b.key })).items.length, 0);
  const solo = ok(await create(f, 'Research', [])).thread;
  ok(await f.send({ thread_id: solo.id }, { key: f.owner.key }));
  assert.equal((await remove(f, thread)).status, 409);
  ok(await remove(f, await meta(f, thread.id)));
  assert.equal((await create(f, 'Research', [f.a.id], key)).status, 410);
  assert.equal((await list(f.b)).custom, undefined);
  assert.notEqual(ok(await create(f, 'Design')).thread.id, thread.id);
});

test('deleting a channel is atomic, removes history, deliveries and open questions, and preserves task access', async (t) => {
  const f = await conversationFixture(t);
  const thread = ok(await create(f)).thread;
  const root = ok(await f.send({ thread_id: thread.id })).message;
  const reply = ok(await f.send({ reply_to: root.id }, { key: f.owner.key })).message;
  ok(await f.send({ reply_to: reply.id }));
  ok(await f.call('/messages/' + root.id, { method: 'PATCH', body: { content: 'Updated' } }));
  ok(await f.call('/messages/' + root.id + '/reactions', { method: 'PUT', body: { emoji: '👍' } }));
  ok(
    await f.call('/topics/' + root.id + '/owner-question', {
      method: 'PUT',
      body: { question: 'Which one?' },
    }),
  );
  const task = ok(
    await f.call('/tasks', {
      body: {
        title: 'Keep this',
        thread_id: thread.id,
        source_message_id: root.id,
        available_to_agents: true,
        idempotency_key: crypto.randomUUID(),
      },
      key: f.owner.key,
    }),
  ).task;
  const closed = ok(await f.send({ thread_id: thread.id })).message;
  ok(
    await f.call('/topics/' + closed.id + '/closed', {
      method: 'PUT',
      body: { closed: true },
      key: f.owner.key,
    }),
  );
  ok(await f.call('/inbox', { key: f.owner.key }));
  const prior = await meta(f, thread.id);
  const last = ok(await f.send({ thread_id: thread.id }, { key: f.owner.key })).message;
  const other = ok(await f.send({ thread_id: 'thr_team' })).message;
  assert.equal((await remove(f, prior)).status, 409);
  const current = await meta(f, thread.id);
  assert.throws(() => f.db.exec('DELETE FROM reaction_events'), /immutable/);
  assert.throws(() => f.db.exec('DELETE FROM message_edits'), /immutable/);
  f.db.exec(
    "CREATE TRIGGER refuse_delete BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT,'stop'); END;",
  );
  assert.equal((await remove(f, current)).status, 503);
  assert.equal((await meta(f, thread.id)).last_message_seq, last.seq);
  assert.equal(ok(await f.call('/tasks/' + task.id)).task.thread_id, thread.id);
  f.db.exec('DROP TRIGGER refuse_delete');
  ok(await remove(f, current));
  for (const table of [
    'message_reactions',
    'reaction_events',
    'message_edits',
    'owner_questions',
    'closed_topics',
  ])
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0, table);
  assert.equal((await f.call('/threads/' + thread.id, { key: f.owner.key })).status, 404);
  assert.equal((await f.call('/messages/' + root.id, { key: f.owner.key })).status, 404);
  assert.equal((await f.send({ thread_id: thread.id })).status, 404);
  assert.equal((await f.call('/messages/' + other.id)).status, 200);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(
    f.db.prepare('SELECT 1 FROM deliveries WHERE message_seq=?').get(last.seq),
    undefined,
  );
  const saved = ok(await f.call('/tasks/' + task.id)).task;
  assert.equal(saved.thread_id, null);
  assert.equal(saved.source_message_id, null);
  assert.equal(saved.revision, task.revision + 1);
  assert.equal(saved.available_to_agents, false);
  assert.equal((await f.call('/tasks/' + task.id, { key: f.b.key })).status, 404);
});

test('deletion protects built-ins, ordinary groups and DMs and invalidates even an older inactive channel', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const cursor = async () =>
    ok(await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } })).threads;
  const first = ok(await create(f)).thread;
  for (const kind of ['group', 'direct']) {
    const { thread } = ok(
      await f.call('/threads', { body: { kind, title: 'Research', members: [f.b.id] } }),
    );
    assert.equal((await remove(f, thread)).status, 404);
  }
  for (const channel of ok(await f.call('/channels')).items)
    assert.equal((await remove(f, channel)).status, 404);
  const before = await cursor();
  ok(await rename(f, first.id, 'Other'));
  const changed = await cursor();
  assert.notEqual(changed, before);
  assert.equal((await remove(f, first)).status, 409);
  const current = await meta(f, first.id);
  ok(await remove(f, current));
  assert.notEqual(await cursor(), changed);
  assert.equal((await remove(f, current)).status, 404);
});

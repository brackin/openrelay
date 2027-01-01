import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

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
    body: {
      title: thread.title,
      revision: thread.revision,
      last_message_seq: thread.last_message_seq ?? null,
    },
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

test('browser sidebar omits only custom rows and consumes the same pages as full discovery', async (t) => {
  const f = await conversationFixture(t);
  const browser = { key: null, headers: { Cookie: await f.session() } };
  const channel = ok(await create(f)).thread;
  ok(await f.send({ to: [f.b.id] }));
  ok(await f.call('/threads', { body: { title: 'Research', members: [f.b.id] } }));
  const empty = ok(await create(f, 'Empty')).thread;
  ok(await f.send({ thread_id: channel.id }));
  const custom = new Set([channel.id, empty.id]);

  for (const sort of ['activity', 'created']) {
    const path = `/threads?sort=${sort}&order=desc`;
    const full = ok(await f.call(path, browser));
    assert.equal(full.items[0].id, sort === 'activity' ? channel.id : empty.id);
    assert.deepEqual(ok(await f.call(path + '&sidebar=0', browser)), full);
    let after = '0';
    for (let i = 0; i <= full.items.length; i++) {
      const page = path + '&limit=1&after=' + encodeURIComponent(after);
      const row = full.items[i];
      after = String(row?.cursor ?? after);
      assert.deepEqual(ok(await f.call(page + '&sidebar=1', browser)), {
        items: row && !custom.has(row.id) ? [row] : [],
        next_cursor: after,
        has_more: i + 1 < full.items.length,
      });
    }
  }
  for (const value of ['true', '1&sidebar=0'])
    await f.expectCall(400, '/threads?sidebar=' + value, browser);
  for (const who of [f.a, f.owner]) {
    await f.expectCall(403, '/threads?sidebar=1', who);
    assert.ok(ok(await f.call('/threads', who)).items.some((item) => item.id === channel.id));
  }
  assert.ok(!ok(await f.call('/threads', f.b)).items.some((item) => item.id === channel.id));
});

test('owner channels reuse group conversations, scope agent access and retry a lost create response safely', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('human', 'human');
  for (const actor of [human, f.a])
    await expectStatus(403, create(f, 'No', [f.b.id], 'bad', actor));
  for (const name of ['', '   ', '#', 'A\nB', '\u200b', 'x'.repeat(65)])
    await expectStatus(400, create(f, name));
  for (const name of [' team ', 'TEAM']) await expectStatus(409, create(f, name));
  const key = crypto.randomUUID(),
    created = ok(await create(f, ' Research ', [f.a.id], key));
  const { thread } = created;
  assert.equal(thread.title, 'Research');
  assert.equal(thread.kind, 'group');
  assert.equal(ok(await create(f, 'Research', [f.a.id], key)).thread.id, thread.id);
  await expectStatus(409, create(f, 'Research', [f.b.id], key));
  await expectStatus(409, create(f, 'research'));
  await expectStatus(400, create(f, 'Other', ['invalid']));
  await f.expectCall(404, '/threads/' + thread.id, { key: f.b.key });
  const list = async (actor) => ok(await f.call('/channels', { key: actor.key }));
  assert.deepEqual(
    (await list(f.a)).items.map((i) => i.id),
    ['thr_team'],
  );
  assert.deepEqual(
    (await list(f.a)).custom.map((i) => i.id),
    [thread.id],
  );
  assert.equal((await list(f.b)).custom, undefined);
  assert.equal((await list(human)).custom[0].title, 'Research');
  const message = ok(await f.send({ thread_id: thread.id }, { key: f.owner.key })).message;
  await expectStatus(403, add(f, thread.id, [f.b.id], f.a));
  await expectStatus(403, rename(f, thread.id, 'Stolen', f.a));
  await expectStatus(403, remove(f, thread, f.a));
  await expectStatus(403, remove(f, thread, human));
  await expectStatus(409, rename(f, thread.id, 'Team'));
  ok(await rename(f, thread.id, 'Design'));
  ok(await add(f, thread.id, [f.b.id]));
  assert.equal((await list(f.b)).custom[0].title, 'Design');
  assert.equal(ok(await f.call('/threads/' + thread.id, { key: f.b.key })).items[0].id, message.id);
  assert.equal(ok(await f.call('/inbox', { key: f.b.key })).items.length, 0);
  const solo = ok(await create(f, 'Research', [])).thread;
  ok(await f.send({ thread_id: solo.id }, { key: f.owner.key }));
  await expectStatus(409, remove(f, thread));
  ok(await remove(f, await meta(f, thread.id)));
  await expectStatus(410, create(f, 'Research', [f.a.id], key));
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
  await expectStatus(409, remove(f, prior));
  const current = await meta(f, thread.id);
  assert.throws(() => f.db.exec('DELETE FROM reaction_events'), /immutable/);
  assert.throws(() => f.db.exec('DELETE FROM message_edits'), /immutable/);
  f.db.exec(
    "CREATE TRIGGER refuse_delete BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT,'stop'); END;",
  );
  await expectStatus(503, remove(f, current));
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
  await f.expectCall(404, '/threads/' + thread.id, { key: f.owner.key });
  await f.expectCall(404, '/messages/' + root.id, { key: f.owner.key });
  await expectStatus(404, f.send({ thread_id: thread.id }));
  await f.expectCall(200, '/messages/' + other.id);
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
  await f.expectCall(404, '/tasks/' + task.id, { key: f.b.key });
});

test('deletion withdraws private offers from closed topics before either callback can fire', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const { f, wake, events, calls } = await wakeFixture(t);
  freezeSqlite(f.db);
  t.after(() => Promise.all([wake.close(), events.close()]));
  const thread = ok(await create(f, 'Plans', [f.a.id, f.b.id])).thread;
  const source = await f.createMessage({ thread_id: thread.id }, { key: f.owner.key });
  ok(
    await f.call('/topics/' + source.id + '/closed', {
      key: f.owner.key,
      method: 'PUT',
      body: { closed: true },
    }),
  );
  const { task } = ok(
    await f.call('/tasks', {
      key: f.owner.key,
      body: {
        title: 'Review',
        thread_id: thread.id,
        source_message_id: source.id,
        available_to_agents: true,
        idempotency_key: crypto.randomUUID(),
      },
    }),
  );
  const pending = async (agent) =>
    ok(await f.call('/inbox?attention_only=1', { key: agent.key })).items;
  for (const agent of [f.a, f.b]) {
    const offers = await pending(agent);
    assert.equal(offers.length, 1);
    assert.equal(offers[0].content.task_id, task.id);
    assert.notEqual(offers[0].thread_id, thread.id);
  }
  ok(await remove(f, await meta(f, thread.id)));
  for (const agent of [f.a, f.b]) {
    assert.deepEqual(await pending(agent), []);
    const saved = ok(await f.call('/tasks/' + task.id, { key: agent.key })).task;
    assert.equal(saved.available_to_agents, false);
    assert.equal(saved.thread_id, null);
  }
  t.mock.timers.tick(5000);
  await Promise.all([wake.runOnce(), events.runOnce()]);
  assert.deepEqual(calls, { native: [], events: [] });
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
    await expectStatus(404, remove(f, thread));
  }
  for (const channel of ok(await f.call('/channels')).items)
    await expectStatus(404, remove(f, channel));
  const before = await cursor();
  ok(await rename(f, first.id, 'Other'));
  const changed = await cursor();
  assert.notEqual(changed, before);
  await expectStatus(409, remove(f, first));
  const current = await meta(f, first.id);
  ok(await remove(f, current));
  assert.notEqual(await cursor(), changed);
  await expectStatus(404, remove(f, current));
});

test('a stale delete cannot erase an edit and replacement channels advance both discovery cursors', async (t) => {
  const f = await conversationFixture(t);
  const first = ok(await create(f)).thread;
  const msg = await f.createMessage({ thread_id: first.id });
  const confirmed = await meta(f, first.id);
  ok(
    await f.call('/messages/' + msg.id, {
      method: 'PATCH',
      body: { content: 'Keep this correction' },
    }),
  );
  assert.equal((await remove(f, confirmed)).status, 409);
  assert.equal((await f.call('/messages/' + msg.id)).data.message.content, 'Keep this correction');
  const before = (await f.call('/threads')).data.next_cursor;
  const prior = f.db
    .prepare('SELECT revision FROM membership_versions WHERE principal_id=?')
    .get(f.a.id);
  ok(await remove(f, await meta(f, first.id)));
  const next = ok(await create(f)).thread;
  assert.deepEqual(
    (await f.call('/threads?after=' + before)).data.items.map((x) => x.id),
    [next.id],
  );
  assert.ok(
    f.db.prepare('SELECT revision FROM membership_versions WHERE principal_id=?').get(f.a.id)
      .revision > prior.revision,
  );
});

test('a rename guards the Unicode title seen by its editor without blocking on new chat', async (t) => {
  const f = await conversationFixture(t);
  const { thread } = (await create(f, 'Etude ✨')).data;
  const edit = (title, expected_title, key = crypto.randomUUID()) =>
    f.call('/threads/' + thread.id, {
      method: 'PATCH',
      key: f.owner.key,
      body: { title, expected_title },
      headers: { 'Idempotency-Key': key },
    });
  await f.createMessage({ thread_id: thread.id }, f.owner);
  const key = crypto.randomUUID();
  assert.equal((await edit('First', thread.title, key)).status, 200);
  assert.equal((await edit('Stale', thread.title)).data.error.code, 'version_conflict');
  assert.equal((await edit('Second', 'First')).status, 200);
  assert.equal((await edit('First', thread.title, key)).data.error.code, 'operation_applied');
  assert.equal(f.db.prepare('SELECT title FROM threads WHERE id=?').get(thread.id).title, 'Second');
});

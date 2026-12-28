// Exercise duplicate chat requests through dispatch and check their persistent effects.
import assert from 'node:assert/strict';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';

const headers = { 'Idempotency-Key': 'same-operation' };
const team = { thread_id: 'thr_team' };
const count = (db, table) => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;

// UPDATEs can be invisible in the final row but still fire triggers and move
// the total_changes() counter used for browser events and summary caches.
function watchUpdates(db, target) {
  db.exec(`CREATE TEMP TABLE writes (n INTEGER);
    CREATE TEMP TRIGGER track_write AFTER UPDATE OF ${target}
    BEGIN INSERT INTO writes VALUES(1); END;`);
  return () => count(db, 'writes');
}

async function identical(twice, request, status = 200) {
  const [a, b] = await twice(request);
  assert.deepEqual([a.status, b.status], [status, status]);
  assert.deepEqual(a.data, b.data);
  return a.data;
}

async function creation(twice, request) {
  const responses = await twice(request);
  const [created, replay] = responses.sort((a, b) => b.status - a.status);
  assert.deepEqual([created.status, replay.status], [201, 200]);
  assert.deepEqual([created.data.replayed, replay.data.replayed], [false, true]);
  return [created.data, replay.data];
}

function channel(f) {
  return f.call('/channels', {
    key: f.owner.key,
    headers,
    body: { title: 'Release notes', members: [f.a.id] },
  });
}

function reaction(method) {
  return async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const path = '/messages/' + root.id + '/reactions';
    const request = { key: f.b.key, method, body: { emoji: '👍' } };
    const adding = method === 'PUT';
    if (!adding) await f.expectCall(200, path, { ...request, method: 'PUT' });
    const data = await identical(twice, () => f.call(path, request));
    assert.equal(data.reactions.length, Number(adding));
    assert.equal(count(f.db, 'message_reactions'), Number(adding));
    const actions = f.db.prepare('SELECT action FROM reaction_events ORDER BY seq').all();
    assert.deepEqual(
      actions.map((row) => row.action),
      adding ? ['added'] : ['added', 'removed'],
    );
  };
}

function acknowledgment(batch) {
  return async (t, twice) => {
    const f = await conversationFixture(t);
    const post = () => f.createMessage({ to: [f.b.id] });
    const first = await post();
    const ids = batch ? [first.id, (await post()).id] : [first.id];
    const path = batch ? '/inbox/ack' : '/messages/' + first.id + '/ack';
    const body = batch ? { message_ids: [...ids, first.id] } : undefined;
    const writes = watchUpdates(f.db, 'acked_at ON deliveries');
    const data = await identical(twice, () => f.call(path, { method: 'POST', key: f.b.key, body }));
    const saved = f.db
      .prepare(`SELECT m.id AS message_id, d.acked_at FROM deliveries d
      JOIN messages m ON m.seq=d.message_seq WHERE d.acked_at IS NOT NULL ORDER BY m.seq`)
      .all();
    assert.deepEqual(
      saved.map((row) => row.message_id),
      ids,
    );
    assert.deepEqual(
      batch ? data.acked : [data],
      saved.map((row) => ({ ...row })),
    );
    assert.equal(count(f.db, 'message_reads'), 0);
    assert.equal(writes(), ids.length, 'only pending deliveries should be updated');
  };
}

function retrieval(url) {
  return async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const path = url.replace('{id}', root.id);
    const pair = await twice(() => f.call(path, { key: f.b.key }));
    for (const response of pair) assert.equal(response.status, 200, path);
    const reads = f.db.prepare('SELECT principal_id,message_seq FROM message_reads').all();
    assert.deepEqual(
      reads.map((row) => ({ ...row })),
      [{ principal_id: f.b.id, message_seq: root.seq }],
    );
    assert.equal(count(f.db, 'browser_message_reads'), 0);
    assert.equal(count(f.db, 'deliveries WHERE acked_at IS NOT NULL'), 0);
  };
}

export const cases = {
  'POST /channels': async (t, twice) => {
    const f = await conversationFixture(t);
    const [first, retry] = await creation(twice, () => channel(f));
    assert.deepEqual(retry.thread, first.thread);
    assert.equal(count(f.db, 'custom_channels'), 1);
    assert.equal(count(f.db, "threads WHERE title='Release notes'"), 1);
  },

  'DELETE /channels/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const { id, title } = (await channel(f)).data.thread;
    const post = await f.createMessage({ thread_id: id });
    const body = { title, last_message_seq: post.seq };
    const request = { key: f.owner.key, method: 'DELETE', body, headers };
    const pair = await twice(() => f.call('/channels/' + id, request));
    const [deleted, retry] = pair.sort((a, b) => a.status - b.status);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.deleted, true);
    assert.equal(retry.status, 409);
    assert.equal(retry.data.error.code, 'operation_applied');
    assert.equal(count(f.db, 'messages'), 0);
    assert.equal(count(f.db, 'deliveries'), 0);
    assert.equal((await channel(f)).status, 410);
  },

  'POST /threads': async (t, twice) => {
    const f = await conversationFixture(t);
    const body = { title: 'Planning', members: [f.b.id] };
    const data = await identical(twice, () => f.call('/threads', { body, headers }), 201);
    assert.equal(data.thread.members.length, 2);
    assert.equal(count(f.db, "threads WHERE title='Planning'"), 1);
    // Two intentional copies with different IDs remain distinct at the same time.
    const distinct = await twice((i) =>
      f.call('/threads', { body, headers: { 'Idempotency-Key': 'new-' + i } }),
    );
    assert.notEqual(distinct[0].data.thread.id, distinct[1].data.thread.id);
    assert.equal(count(f.db, "threads WHERE title='Planning'"), 3);
  },

  'POST /threads/{id}/members': async (t, twice) => {
    const f = await conversationFixture(t);
    const { id } = (await channel(f)).data.thread;
    const body = { members: [f.b.id] };
    const result = await identical(twice, () =>
      f.call('/threads/' + id + '/members', { key: f.owner.key, body }),
    );
    assert.equal(result.members.length, 3);
    assert.equal(f.db.prepare('SELECT revision FROM custom_channels').get().revision, 1);
  },

  'PATCH /threads/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const { id, title } = (await channel(f)).data.thread;
    const body = { expected_title: title, title: 'Release planning' };
    const writes = watchUpdates(f.db, 'title ON threads');
    const result = await identical(twice, () =>
      f.call('/threads/' + id, { key: f.owner.key, method: 'PATCH', body }),
    );
    assert.equal(result.thread.title, body.title);
    await f.expectCall(403, '/threads/' + id, { key: f.a.key, method: 'PATCH', body });
    const channelRow = f.db.prepare('SELECT name_key, revision FROM custom_channels').get();
    assert.deepEqual({ ...channelRow }, { name_key: 'release planning', revision: 1 });
    assert.equal(writes(), 1, 'one rename for a repeated change');
  },

  'POST /messages': async (t, twice) => {
    const f = await conversationFixture(t);
    const body = { to: [f.b.id, f.c.id], content: 'Please review' };
    const [first, retry] = await creation(twice, () =>
      f.send(body, { idempotencyKey: 'one-send' }),
    );
    assert.deepEqual(first.message, retry.message);
    assert.equal(count(f.db, 'messages'), 1);
    assert.equal(count(f.db, 'threads WHERE message_count=1'), 1);
    assert.equal(count(f.db, 'deliveries WHERE wake_requested=1'), 2);
    assert.equal(count(f.db, 'deliveries WHERE acked_at IS NOT NULL'), 0);
  },

  'PATCH /messages/{id}': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const edit = (content) =>
      f.call('/messages/' + root.id, { method: 'PATCH', body: { content } });
    const pair = await twice(() => edit('Correction'));
    assert.deepEqual(
      pair.map((r) => r.status),
      [200, 200],
    );
    assert.deepEqual(pair.map((r) => r.data.changed).sort(), [false, true]);
    assert.deepEqual(pair[0].data.message, pair[1].data.message);
    assert.equal(count(f.db, 'message_edits'), 1);
    const updated = await edit('Second correction');
    assert.ok(updated.data.message.edited_at > pair[0].data.message.edited_at);
    assert.equal(count(f.db, 'message_edits'), 2);
  },

  'POST /messages/{id}/ack': acknowledgment(false),
  'POST /inbox/ack': acknowledgment(true),
  'PUT /messages/{id}/reactions': reaction('PUT'),
  'DELETE /messages/{id}/reactions': reaction('DELETE'),

  'POST /topics/{id}/follow': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const body = { following: true };
    const data = await identical(twice, () =>
      f.call('/topics/' + root.id + '/follow', { key: f.b.key, body }),
    );
    assert.equal(data.following, true);
    const follower = f.db
      .prepare('SELECT following,revision FROM topic_followers WHERE principal_id=?')
      .get(f.b.id);
    assert.deepEqual({ ...follower }, { following: 1, revision: 1 });
  },

  'POST /topics/{id}/read': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const mark = (through_seq) =>
      f.call('/topics/' + root.id + '/read', { key: f.b.key, body: { through_seq } });
    const updates = watchUpdates(f.db, 'read_seq ON topic_read_state');
    const data = await identical(twice, () => mark(root.seq));
    assert.equal(data.read_seq, root.seq);
    assert.equal((await mark(0)).data.read_seq, root.seq);
    assert.equal(count(f.db, 'topic_read_state'), 1);
    assert.equal(count(f.db, 'message_reads'), 0);
    assert.equal(updates(), 0, 'a repeated marker should not rewrite the saved sequence');
  },

  'PUT /topics/{id}/closed': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage({ to: [f.b.id] });
    const request = { key: f.owner.key, method: 'PUT', body: { closed: true } };
    const data = await identical(twice, () => f.call('/topics/' + root.id + '/closed', request));
    assert.equal(data.topic_revision, 1);
    assert.equal(count(f.db, 'closed_topics'), 1);
    assert.equal(count(f.db, 'deliveries WHERE settled=1 AND acked_at IS NOT NULL'), 1);
  },

  'PUT /topics/{id}/owner-question': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const request = { method: 'PUT', body: { question: 'Start today?' } };
    const data = await identical(twice, () =>
      f.call('/topics/' + root.id + '/owner-question', request),
    );
    assert.equal(data.owner_question.question, request.body.question);
    assert.equal(f.db.prepare('SELECT id FROM owner_questions').get().id, 1);
  },

  'DELETE /topics/{id}/owner-question': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const path = '/topics/' + root.id + '/owner-question';
    await f.expectCall(200, path, { method: 'PUT', body: { question: 'Start today?' } });
    const data = await identical(twice, () => f.call(path, { method: 'DELETE', key: f.owner.key }));
    assert.equal(data.owner_question, null);
    const row = f.db.prepare('SELECT id,resolved_by FROM owner_questions').get();
    assert.deepEqual({ ...row }, { id: 2, resolved_by: f.owner.id });
  },

  'POST /browser/read': async (t, twice) => {
    const f = await conversationFixture(t);
    const root = await f.createMessage(team);
    const reply = await f.createMessage({ reply_to: root.id });
    const auth = { key: null, headers: { Cookie: await f.session(), Origin: origin } };
    const mark = (body) => identical(twice, () => f.call('/browser/read', { ...auth, body }));
    await mark({ topic_id: root.id, through_seq: reply.seq });
    assert.equal(count(f.db, 'browser_message_reads'), 1);
    await mark({ message_ids: [root.id] });
    assert.equal(count(f.db, 'browser_message_reads'), 2);
    assert.equal(count(f.db, 'message_reads'), 0);
    assert.equal(count(f.db, 'deliveries WHERE acked_at IS NOT NULL'), 0);
  },

  'GET /team': retrieval('/team'),
  'GET /inbox': retrieval('/inbox'),
  'GET /threads/{id}': retrieval('/threads/thr_team'),
  'GET /threads/{id}/topics': retrieval('/threads/thr_team/topics'),
  'GET /topics/{id}': retrieval('/topics/{id}'),
  'GET /topics/{id}/catch-up': retrieval('/topics/{id}/catch-up?after=0'),
  'GET /messages/{id}': retrieval('/messages/{id}'),
};

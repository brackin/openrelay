import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

async function reply(f, root, who, replyTo = root.id) {
  const result = await f.send({ thread_id: root.thread_id, reply_to: replyTo }, { key: who.key });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.message;
}

async function participants(f, root) {
  const list = await f.call('/threads/' + root.thread_id + '/topics', { key: f.owner.key });
  const status = await f.call(
    '/threads/' + root.thread_id + '/topics/status?message_ids=' + root.id,
    { key: f.owner.key },
  );
  assert.equal(list.status, 200);
  assert.equal(status.status, 200);
  const listed = list.data.items.find((item) => item.id === root.id);
  assert.deepEqual(status.data.items[0].reply_participant_ids, listed.reply_participant_ids);
  assert.equal(status.data.items[0].reply_count, listed.reply_count);
  return listed.reply_participant_ids;
}

test('reply participants are the first three unique repliers, including nested and disabled historical senders', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ thread_id: 'thr_team' })).data.message;
  assert.deepEqual(await participants(f, root), []);
  const first = await reply(f, root, f.b);
  await reply(f, root, f.b);
  await reply(f, root, f.c, first.id);
  assert.deepEqual(
    await participants(f, root),
    [f.b.id, f.c.id],
    'root authors count only when they reply',
  );
  await reply(f, root, f.a);
  await reply(f, root, f.owner);
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
  assert.deepEqual(await participants(f, root), [f.b.id, f.c.id, f.a.id]);
  const team = await f.call('/team', { key: f.owner.key });
  assert.deepEqual(team.data.topics.items[0].reply_participant_ids, [f.b.id, f.c.id, f.a.id]);
  assert.equal(team.data.topics.items[0].reply_count, 5);
});

test('private participant metadata respects conversation access and status polling never records body reads', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id] })).data.message;
  const nested = await reply(f, root, f.b);
  await reply(f, root, f.a, nested.id);
  const shared = (await f.send({ thread_id: 'thr_team' })).data.message;
  const path = '/threads/' + root.thread_id + '/topics/status?message_ids=' + root.id;
  await expectStatus(401, f.call(path, { key: null }));
  for (const suffix of ['/topics', '/topics/status?message_ids=' + root.id])
    await expectStatus(404, f.call('/threads/' + root.thread_id + suffix, { key: f.c.key }));
  await expectStatus(
    404,
    f.call('/threads/thr_team/topics/status?message_ids=' + [shared.id, root.id].join(','), {
      key: f.c.key,
    }),
  );
  const before = f.db.prepare('SELECT * FROM message_reads').all();
  const deliveries = f.db
    .prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id')
    .all();
  const result = await f.call(path, { key: f.b.key });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.items[0].reply_participant_ids, [f.b.id, f.a.id]);
  assert.equal('content' in result.data.items[0], false);
  assert.deepEqual(f.db.prepare('SELECT * FROM message_reads').all(), before);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
    deliveries,
  );
  assert.deepEqual(await participants(f, root), [f.b.id, f.a.id]);
});

test('participant metadata preserves bounded root pages, stable cursors and receipts only for returned roots', async (t) => {
  const f = await conversationFixture(t),
    roots = [];
  for (let index = 0; index < 6; index++) {
    const result = await f.send({
      thread_id: 'thr_random',
      type: 'artifact',
      content: { url: 'https://example.test/context', payload: 'x'.repeat(60000) },
    });
    assert.equal(result.status, 201);
    roots.push(result.data.message);
    await reply(f, result.data.message, f.b);
  }
  const first = await f.call('/threads/thr_random/topics?order=desc&limit=100', { key: f.c.key });
  assert.equal(first.status, 200);
  assert.equal(first.data.items.length, 4);
  assert.equal(first.data.has_more, true);
  assert.ok(Buffer.byteLength(JSON.stringify(first.data.items)) <= 256 * 1024);
  assert.deepEqual(
    first.data.items.map((item) => item.id),
    roots
      .slice(2)
      .reverse()
      .map((root) => root.id),
  );
  assert.ok(
    first.data.items.every(
      (item) => item.reply_participant_ids.length === 1 && item.reply_participant_ids[0] === f.b.id,
    ),
  );
  assert.equal(first.data.next_cursor, String(roots[2].seq));
  const readIds = f.db
    .prepare(
      'SELECT m.id FROM message_reads r JOIN messages m ON m.seq=r.message_seq WHERE principal_id=? ORDER BY m.seq',
    )
    .all(f.c.id)
    .map((item) => item.id);
  assert.deepEqual(
    readIds,
    roots.slice(2).map((root) => root.id),
    'reply avatar metadata does not fetch reply bodies',
  );
  const older = await f.call(
    '/threads/thr_random/topics?order=desc&after=' + first.data.next_cursor,
    { key: f.c.key },
  );
  assert.deepEqual(
    older.data.items.map((item) => item.id),
    roots
      .slice(0, 2)
      .reverse()
      .map((root) => root.id),
  );
  assert.equal(older.data.has_more, false);
  assert.equal(older.data.next_cursor, String(roots[0].seq));
  const one = await f.call('/threads/thr_random/topics?limit=1', { key: f.owner.key });
  assert.deepEqual(
    one.data.items.map((item) => item.id),
    [roots[0].id],
  );
  assert.equal(one.data.has_more, true);
  const next = await f.call('/threads/thr_random/topics?limit=1&after=' + one.data.next_cursor, {
    key: f.owner.key,
  });
  assert.deepEqual(
    next.data.items.map((item) => item.id),
    [roots[1].id],
  );
});

test('questions count toward the final topic page before advancing the cursor or writing receipts', async (t) => {
  const f = await conversationFixture(t);
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const result = await f.send({
      thread_id: 'thr_random',
      type: 'artifact',
      content: { url: 'https://example.test/context', payload: 'x'.repeat(51800) },
    });
    const { id } = result.data.message;
    ids.push(id);
    await expectStatus(
      200,
      f.call('/topics/' + id + '/owner-question', {
        method: 'PUT',
        body: { question: '界'.repeat(200) },
      }),
    );
  }
  for (const [who, compact] of [
    [f.b, 0],
    [f.c, 1],
  ]) {
    const path = '/threads/thr_random/topics?compact=' + compact;
    const page = (await f.call(path, who)).data;
    assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 256 * 1024);
    assert.equal(page.has_more, true);
    assert.deepEqual(
      page.items.map((x) => x.id),
      ids.slice(0, 4),
    );
    assert.equal(page.next_cursor, String(page.items.at(-1).seq));
    assert.equal(
      f.db.prepare('SELECT count(*) n FROM message_reads WHERE principal_id=?').get(who.id).n,
      4,
    );
    const next = (await f.call(path + '&after=' + page.next_cursor, who)).data;
    assert.deepEqual(
      next.items.map((x) => x.id),
      ids.slice(4),
    );
  }
});

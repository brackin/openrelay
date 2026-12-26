import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const ids = (page) => page.items.map((message) => message.id);

test('flat history pages every legacy DM reply by stable sequence in either direction', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id], content: 'Root' })).data.message;
  const reply = (await f.send({ thread_id: root.thread_id, reply_to: root.id, content: 'Reply' }))
    .data.message;
  const nested = (
    await f.send({ thread_id: root.thread_id, reply_to: reply.id, content: 'Nested legacy reply' })
  ).data.message;
  const latest = (await f.send({ thread_id: root.thread_id, content: 'New main message' })).data
    .message;
  f.db
    .prepare('UPDATE messages SET created_at=? WHERE thread_id=?')
    .run(root.created_at, root.thread_id);
  const path = '/threads/' + root.thread_id;
  const asc = await f.call(path + '?limit=2');
  assert.equal(asc.status, 200);
  assert.deepEqual(ids(asc.data), [root.id, reply.id]);
  assert.equal(asc.data.next_cursor, String(reply.seq));
  assert.equal(asc.data.has_more, true);
  assert.deepEqual(ids((await f.call(path + '?after=' + asc.data.next_cursor)).data), [
    nested.id,
    latest.id,
  ]);
  const desc = await f.call(path + '?order=desc&after=0&limit=2');
  assert.deepEqual(ids(desc.data), [latest.id, nested.id]);
  assert.equal(desc.data.next_cursor, String(nested.seq));
  assert.equal(desc.data.has_more, true);
  const incoming = (await f.send({ thread_id: root.thread_id, content: 'Arrives between pages' }))
    .data.message;
  const older = (await f.call(path + '?order=desc&after=' + desc.data.next_cursor)).data;
  assert.deepEqual(ids(older), [reply.id, root.id]);
  assert.equal(older.has_more, false);
  assert.deepEqual(ids((await f.call(path + '?after=' + latest.seq)).data), [incoming.id]);
  const empty = (await f.call(path + '?order=desc&after=' + root.seq)).data;
  assert.deepEqual(empty.items, []);
  assert.equal(empty.next_cursor, String(root.seq));
  assert.equal(empty.has_more, false);
  assert.equal((await f.call('/messages/' + nested.id)).data.message.reply_to, reply.id);
});

test('flat history order validates before reads and preserves privacy, metadata and ACK boundaries', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id] })).data.message;
  const second = (await f.send({ thread_id: root.thread_id, reply_to: root.id })).data.message;
  const path = '/threads/' + root.thread_id;
  for (const suffix of [
    '?order=nope',
    '?order=',
    '?order=desc&order=desc',
    '?order=asc&order=desc',
  ]) {
    const response = await f.call(path + suffix, { key: f.b.key });
    assert.equal(response.status, 400, suffix);
    assert.equal(response.data.error.code, 'invalid_order');
  }
  assert.equal((await f.call(path + '?order=desc', { key: f.c.key })).status, 404);
  await f.call(path + '?order=desc', { key: f.owner.key });
  const metadata = await f.call(path + '?order=desc&metadata_only=1', { key: f.b.key });
  assert.deepEqual(Object.keys(metadata.data), ['thread']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  const page = await f.call(path + '?order=desc&limit=1', { key: f.b.key });
  assert.deepEqual(ids(page.data), [second.id]);
  assert.deepEqual(
    f.db
      .prepare('SELECT message_seq FROM message_reads WHERE principal_id=?')
      .all(f.b.id)
      .map((row) => ({ ...row })),
    [{ message_seq: second.seq }],
  );
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
});

test('descending history byte bounds do not read omitted lookahead messages', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id] })).data.message;
  for (let i = 0; i < 20; i++)
    await f.send({ thread_id: root.thread_id, content: 'x'.repeat(16384) });
  const page = (
    await f.call('/threads/' + root.thread_id + '?order=desc&limit=100', { key: f.b.key })
  ).data;
  assert.ok(page.items.length > 0 && page.items.length < 21);
  assert.equal(page.has_more, true);
  assert.equal(page.next_cursor, String(page.items.at(-1).seq));
  const read = f.db
    .prepare('SELECT message_seq FROM message_reads WHERE principal_id=? ORDER BY message_seq DESC')
    .all(f.b.id)
    .map((row) => row.message_seq);
  assert.deepEqual(
    read,
    page.items.map((message) => message.seq),
  );
});

test('paging a topic skips interleaved messages without changing flat history', async (t) => {
  const f = await conversationFixture(t);
  const send = async (content, parent) =>
    (await f.send({ thread_id: 'thr_team', content, reply_to: parent?.id })).data.message;
  const root = await send('First');
  const other = await send('Second');
  const first = await send('Reply', root);
  const unrelated = await send('Elsewhere', other);
  const last = await send('Another reply', root);
  for (const [order, start, end] of [
    ['asc', first, last],
    ['desc', last, first],
  ]) {
    const path = '/topics/' + root.id + '?limit=1&order=' + order;
    const page = (await f.call(path)).data;
    assert.deepEqual(ids(page), [start.id]);
    assert.equal(page.has_more, true);
    assert.equal(page.next_cursor, String(start.seq));
    const rest = (await f.call(path + '&after=' + page.next_cursor)).data;
    assert.deepEqual(ids(rest), [end.id]);
    assert.equal(rest.has_more, false);
  }
  assert.deepEqual(ids((await f.call('/threads/thr_team?order=asc')).data), [
    root.id,
    other.id,
    first.id,
    unrelated.id,
    last.id,
  ]);
});

for (const scope of ['thread', 'topic root', 'reply']) {
  test(`descending ${scope} pages seek below the cursor and record only returned bodies`, async (t) => {
    const { db, send, call, b } = await conversationFixture(t);
    const post = async (parent) =>
      (await send({ thread_id: 'thr_team', reply_to: parent?.id })).data.message;
    const root = await post();
    await post(root);
    const middle = await post();
    const reply = await post(root);
    const newest = await post();
    const last = await post(root);
    const [path, cursor, expected] = {
      thread: ['/threads/thr_team', last, newest],
      'topic root': ['/threads/thr_team/topics', newest, middle],
      reply: ['/topics/' + root.id, last, reply],
    }[scope];

    // Check the outer page lookup, excluding metadata subqueries on the same indexes.
    const prepare = db.prepare.bind(db);
    const steps = [];
    db.prepare = (sql) => {
      if (/ORDER BY (?:root\.)?seq DESC LIMIT \?/i.test(sql)) {
        for (const row of prepare('EXPLAIN QUERY PLAN ' + sql).all())
          if (row.parent === 0) steps.push(row.detail);
      }
      return prepare(sql);
    };
    const page = await call(path + '?order=desc&limit=1&after=' + cursor.seq, { key: b.key });
    assert.equal(page.status, 200);
    assert.deepEqual(ids(page.data), [expected.id]);
    assert.equal(page.data.next_cursor, String(expected.seq));
    assert.equal(page.data.has_more, true);
    assert.deepEqual(
      prepare('SELECT message_seq FROM message_reads WHERE principal_id=? ORDER BY message_seq')
        .all(b.id)
        .map((row) => row.message_seq),
      scope === 'reply' ? [root.seq, expected.seq] : [expected.seq],
    );
    assert.equal(
      prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
    );
    assert.match(
      steps.join('\n'),
      scope === 'reply'
        ? /messages_topic \(topic_root_id=\? AND seq<\?\)/
        : scope === 'topic root'
          ? /messages_thread_roots \(thread_id=\? AND seq<\?\)/
          : /messages_thread \(thread_id=\? AND seq<\?\)/,
    );
  });
}

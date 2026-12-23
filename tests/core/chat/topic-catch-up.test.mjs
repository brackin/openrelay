import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const rows = async (f, table) => f.db.prepare('SELECT * FROM ' + table).all();
const send = (f, content, replyTo, key = f.a.key, threadId = 'thr_team') =>
  f.send({ thread_id: threadId, content, ...(replyTo ? { reply_to: replyTo } : {}) }, { key });

test('catch-up returns bounded new context with authors, exact pagination and no implicit handling', async (t) => {
  const f = await conversationFixture(t);
  const root = (await send(f, '**Choose a jacket** [Source](https://example.com)')).data.message;
  const replies = [];
  for (let index = 0; index < 5; index++)
    replies.push(
      (await send(f, 'Reply ' + index, root.id, index % 2 ? f.b.key : f.a.key)).data.message,
    );
  const tables = ['deliveries', 'topic_read_state', 'browser_message_reads'];
  const before = await Promise.all(tables.map((table) => rows(f, table)));
  const prepare = f.db.prepare.bind(f.db);
  let plan, pagePlan;
  f.db.prepare = (sql) => {
    if (sql.includes(' AS my_last_reply_seq'))
      plan = prepare('EXPLAIN QUERY PLAN ' + sql)
        .all()
        .map((row) => row.detail)
        .join('\n');
    if (sql.includes('UNION ALL') && sql.includes(' AS sender_name'))
      pagePlan = prepare('EXPLAIN QUERY PLAN ' + sql)
        .all()
        .map((row) => row.detail)
        .join('\n');
    return prepare(sql);
  };
  const first = (await f.call('/topics/' + root.id + '/catch-up?limit=2', { key: f.b.key })).data;
  assert.match(plan, /messages_sender_topic \(sender_id=\? AND topic_root_id=\?\)/);
  assert.match(plan, /messages_topic \(topic_root_id=\?\)/);
  assert.doesNotMatch(pagePlan, /TEMP B-TREE FOR ORDER BY/);
  assert.match(pagePlan, /messages_topic .*seq>\?/);
  assert.equal(first.topic.id, root.id);
  assert.equal(first.topic.sender_name, 'muse');
  assert.equal(first.topic.preview, 'Choose a jacket Source');
  assert.equal(first.topic.content, undefined);
  assert.deepEqual(
    first.items.map((message) => message.id),
    [root.id, replies[0].id],
  );
  assert.ok(first.items.every((message) => message.sender_name === 'muse'));
  assert.equal(first.snapshot_seq, replies.at(-1).seq);
  assert.equal(first.my_last_reply_seq, replies[3].seq);
  assert.equal(first.has_more, true);
  const seen = [...first.items];
  let cursor = first.next_cursor,
    more = first.has_more;
  while (more) {
    const page = (
      await f.call('/topics/' + root.id + '/catch-up?after=' + cursor + '&limit=2', {
        key: f.b.key,
      })
    ).data;
    seen.push(...page.items);
    cursor = page.next_cursor;
    more = page.has_more;
  }
  assert.deepEqual(
    seen.map((message) => message.id),
    [root.id, ...replies.map((message) => message.id)],
  );
  assert.deepEqual(await Promise.all(tables.map((table) => rows(f, table))), before);
  assert.deepEqual(
    (await rows(f, 'message_reads')).map((row) => row.message_seq),
    [root.seq, replies[0].seq, replies[2].seq, replies[4].seq],
  );
  const empty = (await f.call('/topics/' + root.id + '/catch-up?after=' + cursor, { key: f.b.key }))
    .data;
  assert.deepEqual(empty.items, []);
  assert.equal(empty.next_cursor, cursor);
  assert.equal(empty.has_more, false);
  const later = (await send(f, 'Late fact', root.id)).data.message;
  const next = (await f.call('/topics/' + root.id + '/catch-up?after=' + cursor, { key: f.b.key }))
    .data;
  assert.deepEqual(
    next.items.map((message) => message.id),
    [later.id],
  );
});

test('catch-up preserves metadata and uses compact root context without retrieving the root', async (t) => {
  const f = await conversationFixture(t);
  const root = (await send(f, 'x'.repeat(4000))).data.message;
  const reply = (await f.send({ thread_id: 'thr_team', reply_to: root.id, content: 'Choose A' }))
    .data.message;
  await f.call('/messages/' + reply.id + '/reactions', {
    key: f.b.key,
    method: 'PUT',
    body: { emoji: '👍' },
  });
  const page = (
    await f.call('/topics/' + root.id + '/catch-up?after=' + root.seq, { key: f.c.key })
  ).data;
  assert.ok(Array.from(page.topic.preview).length <= 240);
  assert.equal(page.my_last_reply_seq, null);
  assert.deepEqual(page.items[0].reactions, [{ emoji: '👍', count: 1, reacted: false }]);
  const reads = (await rows(f, 'message_reads')).filter((row) => row.principal_id === f.c.id);
  assert.deepEqual(
    reads.map((row) => row.message_seq),
    [reply.seq],
  );
});

test('catch-up byte bounds retain complete messages and only record bodies returned on the page', async (t) => {
  const f = await conversationFixture(t),
    root = (await send(f, 'Big discussion')).data.message;
  const originals = [];
  for (let i = 0; i < 20; i++) {
    const result = await send(f, '🙂'.repeat(4096), root.id);
    assert.equal(result.status, 201);
    originals.push(result.data.message);
  }
  const page = (
    await f.call('/topics/' + root.id + '/catch-up?after=' + root.seq + '&limit=50', {
      key: f.c.key,
    })
  ).data;
  assert.ok(page.items.length > 0 && page.items.length < originals.length);
  assert.ok(page.items.every((message) => message.content === '🙂'.repeat(4096)));
  assert.equal(page.has_more, true);
  assert.equal(page.next_cursor, String(page.items.at(-1).seq));
  assert.deepEqual(
    (await rows(f, 'message_reads'))
      .filter((row) => row.principal_id === f.c.id)
      .map((row) => row.message_seq),
    page.items.map((message) => message.seq),
  );
  const remaining = (
    await f.call('/topics/' + root.id + '/catch-up?after=' + page.next_cursor + '&limit=50', {
      key: f.c.key,
    })
  ).data;
  assert.deepEqual(
    [...page.items, ...remaining.items].map((message) => message.id),
    originals.map((message) => message.id),
  );
});

test('catch-up validates bounds and preserves private topic access', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id], content: 'Private' })).data.message;
  const path = '/topics/' + root.id + '/catch-up';
  await expectStatus(404, f.call(path, { key: f.c.key }));
  await expectStatus(200, f.call(path, { key: f.owner.key }));
  const before = await rows(f, 'message_reads');
  for (const query of [
    'after=-1',
    'after=1.5',
    'after=9007199254740992',
    'after=1&after=2',
    'limit=0',
    'limit=51',
    'limit=1.1',
    'limit=1&limit=2',
    'order=desc',
  ])
    assert.equal((await f.call(path + '?' + query, { key: f.b.key })).status, 400, query);
  assert.deepEqual(await rows(f, 'message_reads'), before);
  assert.equal((await f.call(path, { key: f.b.key })).data.items[0].id, root.id);
  f.db
    .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
    .run(root.thread_id, f.b.id);
  await expectStatus(404, f.call(path, { key: f.b.key }));
});

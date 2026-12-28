import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, hash } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

function direct(f) {
  return f.createMessage({ to: [f.b.id], content: 'Private question' });
}

test('existing DM clients gain nested topics while flat history, reply parents, deliveries and retries stay compatible', async (t) => {
  const f = await conversationFixture(t),
    root = await direct(f),
    thread = root.thread_id;
  const replyBody = { thread_id: thread, reply_to: root.id, content: 'Answer' };
  const first = await f.send(replyBody, { key: f.b.key, idempotencyKey: 'unchanged-client' });
  assert.equal(first.status, 201);
  const reply = first.data.message;
  const nested = await f.createMessage({
    thread_id: thread,
    reply_to: reply.id,
    content: 'Follow-up',
  });
  const ownReply = await f.createMessage({
    thread_id: thread,
    reply_to: nested.id,
    content: 'More context',
  });
  for (const item of [reply, nested, ownReply]) assert.equal(item.topic_root_id, root.id);
  assert.equal(nested.reply_to, reply.id);
  assert.equal(ownReply.reply_to, nested.id);
  const delivery = async (message) =>
    f.db
      .prepare('SELECT recipient_id,wake_requested FROM deliveries WHERE message_seq=?')
      .all(message.seq)
      .map((row) => ({ ...row }));
  assert.deepEqual(await delivery(reply), [{ recipient_id: f.a.id, wake_requested: 1 }]);
  assert.deepEqual(
    await delivery(ownReply),
    [{ recipient_id: f.b.id, wake_requested: 1 }],
    'DM self-replies still notify the other participant',
  );
  const retry = await f.send(replyBody, { key: f.b.key, idempotencyKey: 'unchanged-client' });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);
  assert.equal(retry.data.message.id, reply.id);
  assert.deepEqual(
    (await f.call('/threads/' + thread)).data.items.map((m) => m.id),
    [root.id, reply.id, nested.id, ownReply.id],
  );
  const roots = await f.call('/threads/' + thread + '/topics');
  assert.deepEqual(
    roots.data.items.map((m) => m.id),
    [root.id],
  );
  assert.equal(roots.data.items[0].reply_count, 3);
  const asc = await f.call('/topics/' + root.id + '?limit=2');
  assert.deepEqual(
    asc.data.items.map((m) => m.id),
    [reply.id, nested.id],
  );
  assert.equal(asc.data.has_more, true);
  assert.equal(asc.data.next_cursor, String(nested.seq));
  assert.deepEqual(
    (await f.call('/topics/' + root.id + '?after=' + asc.data.next_cursor)).data.items.map(
      (m) => m.id,
    ),
    [ownReply.id],
  );
  const desc = await f.call('/topics/' + root.id + '?order=desc&limit=2');
  assert.equal(desc.data.root.id, root.id);
  assert.deepEqual(
    desc.data.items.map((m) => m.id),
    [ownReply.id, nested.id],
  );
  assert.equal(desc.data.next_cursor, String(nested.seq));
  const older = await f.call('/topics/' + root.id + '?order=desc&after=' + desc.data.next_cursor);
  assert.deepEqual(
    older.data.items.map((m) => m.id),
    [reply.id],
  );
  assert.equal(older.data.has_more, false);
  const newest = await f.createMessage({
    thread_id: thread,
    reply_to: root.id,
    content: 'Latest reply',
  });
  assert.deepEqual(
    (await f.call('/topics/' + root.id + '?after=' + ownReply.seq)).data.items.map((m) => m.id),
    [newest.id],
  );
  await f.expectCall(400, '/topics/' + root.id + '?order=sideways');
});

test('DM topics preserve private access and human observers cannot send or enroll themselves', async (t) => {
  const f = await conversationFixture(t),
    root = await direct(f),
    thread = root.thread_id;
  const human = await f.identity('observer', 'human');
  for (const path of [
    '/threads/' + thread + '/topics',
    '/topics/' + root.id,
    '/threads/' + thread + '/topics/status?message_ids=' + root.id,
  ]) {
    assert.equal((await f.call(path, { key: f.c.key })).status, 404, path);
    assert.equal((await f.call(path, { key: f.owner.key })).status, 200, path);
    assert.equal((await f.call(path, { key: human.key })).status, 200, path);
  }
  const privateError = (await f.call('/topics/' + root.id, { key: f.c.key })).data.error;
  const missingError = (await f.call('/topics/missing', { key: f.c.key })).data.error;
  assert.equal(privateError.code, missingError.code);
  assert.equal(privateError.message, missingError.message);
  for (const key of [f.owner.key, human.key]) {
    const observerReply = await f.send(
      { thread_id: thread, reply_to: root.id, content: 'Unauthorized reply' },
      { key },
    );
    assert.equal(observerReply.status, 403);
    assert.equal(observerReply.data.error.code, 'direct_observer');
  }
  assert.deepEqual(
    f.db
      .prepare('SELECT principal_id FROM thread_members WHERE thread_id=? ORDER BY principal_id')
      .all(thread)
      .map((m) => m.principal_id),
    [f.b.id, f.a.id].sort(),
  );
  const different = await f.createMessage({ thread_id: 'thr_team', content: 'A separate root' });
  await expectStatus(404, f.send({ thread_id: thread, reply_to: different.id }));
  await f.expectCall(404, '/topics/' + root.id + '/follow', {
    key: f.c.key,
    body: { following: true },
  });
  const follow = await f.call('/topics/' + root.id + '/follow', {
    key: f.b.key,
    body: { following: true },
  });
  assert.equal(follow.status, 400);
  assert.equal(follow.data.error.code, 'invalid_thread_kind');
});

test('private root status lists repliers without fetching bodies and validates every requested ID', async (t) => {
  const f = await conversationFixture(t),
    root = await direct(f),
    thread = root.thread_id;
  const second = await f.createMessage({ thread_id: thread, content: 'New root' });
  const first = await f.createMessage({ reply_to: root.id }, f.b);
  const reply = await f.createMessage({ reply_to: first.id });
  const deliveries = () =>
    f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all();
  const before = deliveries();
  await f.expectCall(401, '/threads/' + thread + '/topics/status?message_ids=' + root.id, {
    key: null,
  });
  const check = (query) =>
    f.call('/threads/' + thread + '/topics/status' + query, { key: f.b.key });
  const status = await check('?message_ids=' + [second.id, root.id, second.id].join(','));
  assert.equal(status.status, 200);
  assert.deepEqual(
    status.data.items.map((m) => m.id),
    [second.id, root.id],
  );
  assert.deepEqual(status.data.items[1], {
    id: root.id,
    last_activity: reply.created_at,
    last_seq: reply.seq,
    reply_count: 2,
    reply_participant_ids: [f.b.id, f.a.id],
    unread_count: 2,
  });
  assert.deepEqual(deliveries(), before);
  const topics = await f.call('/threads/' + thread + '/topics', f.owner);
  assert.deepEqual(topics.data.items[0].reply_participant_ids, [f.b.id, f.a.id]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  for (const query of [
    '',
    '?message_ids=',
    '?message_ids=' + root.id + ',',
    '?message_ids=bad%20id',
    '?message_ids=' + root.id + '&message_ids=' + second.id,
    '?message_ids=' + Array(51).fill(root.id).join(','),
  ])
    assert.equal((await check(query)).status, 400, query);
  for (const id of ['missing', reply.id])
    await expectStatus(404, check('?message_ids=' + root.id + ',' + id));
  const outside = await f.createMessage({ thread_id: 'thr_team', content: 'Other thread' });
  await expectStatus(404, check('?message_ids=' + outside.id));
  await f.expectCall(
    404,
    `/threads/thr_team/topics/status?message_ids=${outside.id},${root.id}`,
    f.c,
  );
  await f.call('/topics/' + root.id + '/read', { key: f.b.key, body: { through_seq: root.seq } });
  assert.equal((await check('?message_ids=' + root.id)).data.items[0].unread_count, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('newest thread/root pages and bounded reply pages support both live tails and older history without marking omitted content', async (t) => {
  const f = await conversationFixture(t),
    root = await direct(f),
    thread = root.thread_id;
  const second = await f.createMessage({ thread_id: thread, content: 'Second root' });
  const third = await f.createMessage({ thread_id: thread, content: 'Third root' });
  const newestRoots = await f.call('/threads/' + thread + '/topics?order=desc&limit=2', {
    key: f.owner.key,
  });
  assert.deepEqual(
    newestRoots.data.items.map((m) => m.id),
    [third.id, second.id],
  );
  assert.equal(newestRoots.data.has_more, true);
  assert.deepEqual(
    (
      await f.call(
        '/threads/' + thread + '/topics?order=desc&after=' + newestRoots.data.next_cursor,
        { key: f.owner.key },
      )
    ).data.items.map((m) => m.id),
    [root.id],
  );
  const group = (await f.call('/threads', { body: { title: 'Recent group', members: [f.b.id] } }))
    .data.thread;
  const newestThreads = await f.call('/threads?order=desc&limit=1');
  assert.equal(newestThreads.data.items[0].id, group.id);
  assert.equal(newestThreads.data.has_more, true);
  assert.equal(newestThreads.data.next_cursor, String(newestThreads.data.items[0].cursor));
  const olderThreads = await f.call('/threads?order=desc&after=' + newestThreads.data.next_cursor);
  assert.deepEqual(
    olderThreads.data.items.map((item) => item.id),
    [thread, 'thr_team'],
  );
  assert.deepEqual(
    (await f.call('/threads')).data.items.map((item) => item.id),
    ['thr_team', thread, group.id],
  );
  const hidden = (
    await f.call('/threads', {
      key: f.owner.key,
      body: { title: 'Only owner and Codex', members: [f.c.id] },
    })
  ).data.thread;
  assert.ok(
    !(await f.call('/threads?order=desc')).data.items.some((item) => item.id === hidden.id),
  );
  await f.expectCall(400, '/threads?order=invalid');
  const replies = [];
  for (let n = 0; n < 6; n++) {
    const sent = await f.send({
      thread_id: thread,
      reply_to: root.id,
      type: 'artifact',
      content: { url: 'https://example.test/context', payload: 'x'.repeat(60000) },
    });
    assert.equal(sent.status, 201);
    replies.push(sent.data.message);
  }
  const newest = await f.call('/topics/' + root.id + '?order=desc&limit=100', { key: f.b.key });
  assert.equal(newest.data.items.length, 4, 'byte limit applies before read receipts');
  assert.equal(newest.data.has_more, true);
  assert.deepEqual(
    newest.data.items.map((m) => m.id),
    replies
      .slice(2)
      .reverse()
      .map((m) => m.id),
  );
  assert.equal(newest.data.next_cursor, String(replies[2].seq));
  const readIds = f.db
    .prepare(
      'SELECT m.id FROM message_reads r JOIN messages m ON m.seq=r.message_seq WHERE principal_id=? ORDER BY m.seq',
    )
    .all(f.b.id)
    .map((m) => m.id);
  assert.deepEqual(readIds, [root.id, ...replies.slice(2).map((m) => m.id)]);
  const older = await f.call(
    '/topics/' + root.id + '?order=desc&after=' + newest.data.next_cursor,
    { key: f.b.key },
  );
  assert.deepEqual(
    older.data.items.map((m) => m.id),
    replies
      .slice(0, 2)
      .reverse()
      .map((m) => m.id),
  );
  assert.equal(older.data.has_more, false);
});

test('0025 backfills nested private replies without changing delivery, hashes, receipts or existing raw client credentials', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0025' });
  for (const id of ['legacy_dm', 'other_dm']) {
    f.db
      .prepare("INSERT INTO threads(id,title,created_by,kind) VALUES (?,?,'muse','direct')")
      .run(id, id);
    for (const member of [f.a, f.b])
      f.db
        .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)')
        .run(id, member.id);
  }
  async function legacy(id, replyTo = null, thread = 'legacy_dm') {
    const content = 'Saved ' + id,
      idempotencyKey = 'legacy-' + id;
    const requestHash = await hash(
      JSON.stringify({
        destination: thread,
        type: 'text',
        content,
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    );
    f.db
      .prepare(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to)
      VALUES (?,?,'muse','text',?,?,?,?)`)
      .run(id, thread, JSON.stringify(content), idempotencyKey, requestHash, replyTo);
    return { id, content, idempotencyKey, requestHash };
  }
  const root = await legacy('legacy_root'),
    reply = await legacy('legacy_reply', root.id),
    nested = await legacy('legacy_nested', reply.id);
  const other = await legacy('other_root', null, 'other_dm');
  f.db
    .prepare(
      "INSERT INTO deliveries(recipient_id,message_seq,acked_at,wake_requested) SELECT 'grok',seq,'2026-01-01T00:00:00Z',0 FROM messages WHERE id=?",
    )
    .run(reply.id);
  f.db
    .prepare(
      "INSERT INTO message_reads(message_seq,principal_id,read_at) SELECT seq,'grok','2026-01-02T00:00:00Z' FROM messages WHERE id=?",
    )
    .run(reply.id);
  const before = f.db.prepare('SELECT * FROM messages ORDER BY seq').all();
  const deliveries = f.db.prepare('SELECT * FROM deliveries').all();
  const receipts = f.db.prepare('SELECT * FROM message_reads').all();
  const tokens = f.db.prepare('SELECT * FROM tokens ORDER BY id').all();
  migrate(f.db, 'migrations');
  const after = f.db.prepare('SELECT * FROM messages ORDER BY seq').all();
  // Later migrations add text_mentions (0029, since retired) and edited_at (0043, null until edited).
  assert.deepEqual(
    after.map(
      ({
        topic_root_id: _,
        text_mentions: _spans,
        edited_at: _edited,
        audience: _audience,
        ...row
      }) => row,
    ),
    before.map(({ topic_root_id: _, ...row }) => row),
  );
  assert.ok(after.every((row) => row.text_mentions === '[]' && row.edited_at === null));
  assert.deepEqual(
    after.map((row) => row.topic_root_id),
    [null, root.id, root.id, null],
  );
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries').all(),
    deliveries.map((row) => Object.assign(row, { settled: 0 })),
  );
  assert.deepEqual(f.db.prepare('SELECT * FROM message_reads').all(), receipts);
  assert.deepEqual(f.db.prepare('SELECT * FROM tokens ORDER BY id').all(), tokens);
  const retry = await f.send(
    { thread_id: 'legacy_dm', reply_to: root.id, content: reply.content },
    { idempotencyKey: reply.idempotencyKey },
  );
  assert.equal(retry.status, 200);
  assert.equal(retry.data.replayed, true);
  assert.equal(retry.data.message.id, reply.id);
  assert.equal(retry.data.message.topic_root_id, root.id);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries').all(),
    deliveries.map((row) => Object.assign(row, { settled: 0 })),
  );
  assert.equal((await f.call('/threads/legacy_dm/topics')).data.items[0].reply_count, 2);
  assert.deepEqual(
    (await f.call('/topics/' + root.id)).data.items.map((m) => m.id),
    [reply.id, nested.id],
  );
  assert.equal((await f.call('/threads/legacy_dm')).data.items.length, 3);
  await f.expectCall(404, '/topics/' + root.id, { key: f.c.key });
  const newNested = await f.send(
    { thread_id: 'legacy_dm', reply_to: nested.id, content: 'New reply to old nested reply' },
    { key: f.b.key },
  );
  assert.equal(newNested.status, 201);
  assert.equal(newNested.data.message.topic_root_id, root.id);
  assert.throws(
    () => f.db.prepare('UPDATE messages SET topic_root_id=? WHERE id=?').run(other.id, nested.id),
    /agentpeerchat_invalid_topic/,
  );
  assert.throws(
    () => f.db.prepare('UPDATE messages SET reply_to=? WHERE id=?').run(other.id, nested.id),
    /agentpeerchat_invalid_topic/,
  );
  assert.throws(
    () =>
      f.db
        .prepare(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to,topic_root_id)
    VALUES ('bad_topic','legacy_dm','muse','text','"Invalid"','bad_key','hash',?,?)`)
        .run(nested.id, other.id),
    /agentpeerchat_invalid_topic/,
  );
});

test('a reply that names no conversation joins its source’s, with the same access rules', async (t) => {
  const f = await conversationFixture(t),
    root = await direct(f),
    thread = root.thread_id;
  const reply = await f.send({ reply_to: root.id, content: 'Answer' }, { key: f.b.key });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  assert.equal(reply.data.message.thread_id, thread);
  assert.equal(reply.data.message.topic_root_id, root.id);
  assert.equal(reply.data.message.reply_to, root.id);
  // A message the sender cannot read looks missing, as an unknown ID does.
  const hidden = await f.send({ reply_to: root.id, content: 'Peek' }, { key: f.c.key });
  const missing = await f.send({ reply_to: 'msg_missing', content: 'Peek' }, { key: f.c.key });
  assert.equal(hidden.status, 404);
  assert.deepEqual(
    [hidden.data.error.code, hidden.data.error.message],
    [missing.data.error.code, missing.data.error.message],
  );
  // Reading is not sending: a human observer still cannot post in a DM.
  const observed = await f.send({ reply_to: root.id, content: 'Hi' }, { key: f.owner.key });
  assert.equal(observed.status, 403);
  assert.equal(observed.data.error.code, 'direct_observer');
  // Without any destination, the error says which fields can give one.
  const nowhere = await f.send({ content: 'Lost' });
  assert.equal(nowhere.status, 400);
  assert.equal(nowhere.data.error.code, 'invalid_destination');
  assert.match(nowhere.data.error.message, /thread_id.*to.*reply_to/);
  // A guessed channel name and an unknown recipient say where real IDs come from.
  const guessed = await f.send({ thread_id: 'team', content: 'Hi' });
  assert.equal(guessed.status, 404);
  assert.match(guessed.data.error.message, /thr_team/);
  const stranger = await f.send({ to: ['prn_nobody'], content: 'Hi' });
  assert.equal(stranger.status, 400);
  assert.match(stranger.data.error.message, /prn_nobody/);
});

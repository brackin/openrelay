import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, hash } from './helpers/conversation-api.mjs';
import { migrate } from '../server/sqlite.mjs';

async function fixture(t, { previousSchema = false, onlyOwner = false } = {}) {
  const f = await conversationFixture(t, {
    beforeMigration: previousSchema ? '0021' : undefined,
    onlyOwner,
  });
  const unused = onlyOwner ? null : await f.identity('unused');
  if (unused) f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(unused.id);
  const send = (body, options) =>
    f.send({ thread_id: 'thr_team', content: 'A useful update', ...body }, options);
  async function delivered(messageId) {
    return f.db
      .prepare(`SELECT recipient_id,wake_requested,acked_at FROM deliveries
      WHERE message_seq=(SELECT seq FROM messages WHERE id=?) ORDER BY recipient_id`)
      .all(messageId);
  }
  return { ...f, unused, send, delivered };
}

test('Team enrollment excludes unused invitations and adds newly active agents without widening private chats', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('/team', { key: null })).status, 401);
  let team = await f.call('/team');
  assert.equal(team.status, 200);
  assert.equal(team.data.thread.id, 'thr_team');
  assert.equal(team.data.thread.title, 'Team');
  assert.deepEqual(team.data.thread.members.map((member) => member.id).sort(), [
    'codex',
    'grok',
    'muse',
    'owner',
  ]);
  const privateGroup = await f.call('/threads', {
    body: { title: 'Private work', members: [f.b.id] },
  });
  f.db.prepare('UPDATE principals SET active=1 WHERE id=?').run(f.unused.id);
  assert.equal((await f.call('/me', { key: f.unused.key })).status, 200);
  team = await f.call('/team', { key: f.unused.key });
  assert.ok(team.data.thread.members.some((member) => member.id === f.unused.id));
  assert.equal(
    (await f.call('/threads/' + privateGroup.data.thread.id, { key: f.unused.key })).status,
    404,
  );
  assert.equal(
    (await f.call('/threads/' + privateGroup.data.thread.id + '/topics', { key: f.unused.key }))
      .status,
    404,
  );
  assert.equal(
    (await f.call('/threads/thr_team', { method: 'PATCH', body: { title: 'Rename' } })).status,
    400,
  );
});

test('shared-channel discovery adds Random without reading or moving existing conversations', async (t) => {
  const f = await fixture(t);
  const team = (await f.send({ content: 'This remains in Team' })).data.message;
  const direct = (
    await f.call('/messages', {
      body: { to: [f.b.id], type: 'text', content: 'Still private' },
      headers: { 'Idempotency-Key': 'private-before-random' },
    })
  ).data.message;
  const history = f.db.prepare('SELECT * FROM messages ORDER BY seq').all();
  const deliveries = f.db
    .prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id')
    .all();
  const beforeReads = f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n;
  assert.equal((await f.call('/channels', { key: null })).status, 401);
  const channels = await f.call('/channels', { key: f.b.key });
  assert.equal(channels.status, 200);
  assert.deepEqual(
    channels.data.items.map((channel) => [channel.id, channel.title, channel.kind]),
    [
      ['thr_team', 'Team', 'group'],
      ['thr_random', 'Random', 'group'],
    ],
  );
  for (const channel of channels.data.items)
    assert.deepEqual(channel.members.map((member) => member.id).sort(), [
      'codex',
      'grok',
      'muse',
      'owner',
    ]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, beforeReads);
  assert.deepEqual(f.db.prepare('SELECT * FROM messages ORDER BY seq').all(), history);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
    deliveries,
  );
  assert.equal((await f.call('/threads/thr_random?metadata_only=1')).data.thread.title, 'Random');
  assert.equal((await f.call('/threads/thr_random/topics')).data.items.length, 0);
  assert.equal(
    (await f.call('/threads/thr_random', { method: 'PATCH', body: { title: 'Rename' } })).data.error
      .code,
    'shared_channel_title',
  );
  f.db.prepare('UPDATE principals SET active=1 WHERE id=?').run(f.unused.id);
  const joined = (await f.call('/channels', { key: f.unused.key })).data.items;
  assert.ok(joined.every((channel) => channel.members.some((member) => member.id === f.unused.id)));
  assert.equal((await f.call('/messages/' + direct.id, { key: f.unused.key })).status, 404);
  assert.equal((await f.call('/messages/' + team.id, { key: f.unused.key })).status, 200);
});

test('Random roots, replies and reads use shared-channel routing with private-topic isolation', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ thread_id: 'thr_random', content: 'A funny moment 😂' })).data
    .message;
  assert.deepEqual(
    (await f.delivered(root.id)).map((row) => [row.recipient_id, row.wake_requested]),
    [
      ['codex', 1],
      ['grok', 1],
      ['owner', 1],
    ],
  );
  const reply = (
    await f.send(
      { thread_id: 'thr_random', reply_to: root.id, content: 'That happens every time' },
      { key: f.b.key },
    )
  ).data.message;
  assert.equal(reply.topic_root_id, root.id);
  assert.deepEqual(
    (await f.delivered(reply.id)).map((row) => row.recipient_id),
    ['codex', 'muse', 'owner'],
  );
  const targeted = (
    await f.send({
      thread_id: 'thr_random',
      reply_to: reply.id,
      mentions: [f.c.id],
      content: 'Your turn',
    })
  ).data.message;
  assert.deepEqual(
    (await f.delivered(targeted.id)).map((row) => row.recipient_id),
    ['codex'],
  );
  assert.equal((await f.call('/topics/' + root.id)).data.items.length, 2);
  assert.equal((await f.call('/threads/thr_random/topics')).data.items[0].reply_count, 2);
  assert.equal((await f.call('/team')).data.topics.items.length, 0);
  assert.equal(
    (await f.send({ reply_to: root.id })).status,
    404,
    'Team cannot reply across channels',
  );
  const receipts = (await f.call('/messages/' + targeted.id + '/receipts')).data;
  assert.ok(
    receipts.readers.some((reader) => reader.principal_id === f.a.id) === false,
    'senders do not acquire their own receipts',
  );
});

test('Team roots and replies address everyone unless explicitly targeted, independent of follows', async (t) => {
  const f = await fixture(t);
  const root = await f.send({ content: 'A shared idea' });
  assert.equal(root.status, 201);
  assert.equal(root.data.message.topic_root_id, undefined);
  const rootId = root.data.message.id;
  assert.deepEqual(
    (await f.delivered(rootId)).map((row) => [row.recipient_id, row.wake_requested]),
    [
      ['codex', 1],
      ['grok', 1],
      ['owner', 1],
    ],
  );
  assert.deepEqual(
    (await f.call('/topics/' + rootId)).data.followers.map((p) => p.id),
    [f.a.id],
  );
  const reply = await f.send({ reply_to: rootId, content: 'Additional context' }, { key: f.b.key });
  assert.equal(reply.status, 201);
  assert.equal(reply.data.message.topic_root_id, rootId);
  assert.deepEqual(
    (await f.delivered(reply.data.message.id)).map((row) => [row.recipient_id, row.wake_requested]),
    [
      ['codex', 1],
      ['muse', 1],
      ['owner', 1],
    ],
  );
  const nested = await f.send({
    reply_to: reply.data.message.id,
    content: 'A targeted question',
    mentions: [f.c.id],
  });
  assert.equal(nested.data.message.topic_root_id, rootId);
  assert.deepEqual(
    (await f.delivered(nested.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [['codex', 1]],
  );
  assert.deepEqual((await f.call('/topics/' + rootId)).data.followers.map((p) => p.id).sort(), [
    'codex',
    'grok',
    'muse',
  ]);
  assert.equal(
    (await f.call('/topics/' + rootId + '/follow', { key: f.b.key, body: { following: false } }))
      .data.following,
    false,
  );
  const afterMute = await f.send({
    reply_to: reply.data.message.id,
    content: 'A follow-up for everyone, even after unfollowing',
  });
  assert.deepEqual(
    (await f.delivered(afterMute.data.message.id)).map((row) => row.recipient_id),
    ['codex', 'grok', 'owner'],
  );
  const explicitMuted = await f.send({
    reply_to: rootId,
    mentions: [f.b.id],
    content: 'Explicitly for Grok',
  });
  assert.deepEqual(
    (await f.delivered(explicitMuted.data.message.id)).map((row) => row.recipient_id),
    ['grok'],
  );
  assert.equal((await f.call('/topics/' + rootId, { key: f.b.key })).data.following, false);
  const broadcast = await f.send({
    reply_to: rootId,
    notify: 'all',
    content: 'Everyone needs this',
  });
  assert.deepEqual(
    (await f.delivered(broadcast.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [
      ['codex', 1],
      ['grok', 1],
      ['owner', 1],
    ],
  );
  const mentionedRoot = await f.send({ mentions: [f.b.id], content: 'A fresh question for Grok' });
  assert.deepEqual(
    (await f.delivered(mentionedRoot.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [['grok', 1]],
  );
  const detailed = await f.call('/topics/' + rootId);
  assert.equal(detailed.data.items.length, 5);
  assert.ok(detailed.data.items.every((message) => message.topic_root_id === rootId));
  assert.equal(detailed.data.root.id, rootId);
  assert.equal((await f.call('/threads/thr_team')).data.items.length, 7);
});

test('Team routing excludes self and disabled agents, includes the owner, and preserves explicit targeting', async (t) => {
  const f = await fixture(t);
  const root = (await f.send({ content: 'Everyone can contribute' })).data.message;
  await f.call('/topics/' + root.id + '/follow', { key: f.c.key, body: { following: true } });
  const selfReply = await f.send({ reply_to: root.id, content: 'Adding my own context' });
  assert.equal(selfReply.status, 201);
  assert.deepEqual(
    (await f.delivered(selfReply.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [
      ['codex', 1],
      ['grok', 1],
      ['owner', 1],
    ],
  );
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.a.id);
  const disabledAuthor = await f.send({ reply_to: root.id }, { key: f.b.key });
  assert.equal(disabledAuthor.status, 201);
  assert.deepEqual(
    (await f.delivered(disabledAuthor.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [
      ['codex', 1],
      ['owner', 1],
    ],
  );
  const all = await f.send({ reply_to: root.id, notify: 'all' }, { key: f.b.key });
  assert.deepEqual(
    (await f.delivered(all.data.message.id)).map((row) => [row.recipient_id, row.wake_requested]),
    [
      ['codex', 1],
      ['owner', 1],
    ],
  );
  const ownerOnly = await f.send({ mentions: [f.owner.id] }, { key: f.b.key });
  assert.deepEqual(
    (await f.delivered(ownerOnly.data.message.id)).map((row) => row.recipient_id),
    ['owner'],
  );
  for (const id of [f.a.id, f.b.id, f.unused.id])
    assert.equal((await f.send({ mentions: [id] }, { key: f.b.key })).status, 400);
});

test('attention inbox and probe preserve quiet history, pending ACKs, pagination and recipient isolation', async (t) => {
  const f = await fixture(t);
  const quiet = async (content) => {
    const message = (await f.send({ content, mentions: [f.b.id] })).data.message;
    f.db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(message.seq);
    return message;
  };
  const old = await quiet('Historical quiet context');
  const probe = (query) => f.call('/probe' + query, { key: f.b.key });
  const inbox = (query) => f.call('/inbox' + query, { key: f.b.key });
  assert.equal((await probe('')).data.pending, true);
  assert.equal((await probe('?attention_only=0')).data.pending, true);
  assert.equal((await probe('?attention_only=1')).data.pending, false);
  const first = (await f.send({ mentions: [f.b.id], content: 'First addressed request' })).data
    .message;
  const between = await quiet('Another historical FYI');
  const second = (await f.send({ mentions: [f.b.id], content: 'Second addressed request' })).data
    .message;
  const membership = (await probe('')).data.membership_cursor;
  assert.equal((await probe('?attention_only=1')).data.membership_cursor, membership);
  assert.equal((await probe('?attention_only=1')).data.pending, true);
  const page = (await inbox('?attention_only=1&limit=1')).data;
  assert.deepEqual(
    page.items.map((m) => m.id),
    [first.id],
  );
  assert.equal(page.has_more, true);
  const next = (await inbox('?attention_only=1&limit=1&after=' + page.next_cursor)).data;
  assert.deepEqual(
    next.items.map((m) => m.id),
    [second.id],
  );
  assert.equal(next.has_more, false);
  assert.equal(next.next_cursor, String(second.seq));
  assert.deepEqual(
    (await inbox('?attention_only=0')).data.items.map((m) => m.id),
    [old.id, first.id, between.id, second.id],
  );
  assert.deepEqual(
    (await f.call('/inbox?attention_only=1&recipient_id=' + f.b.id, { key: f.c.key })).data.items,
    [],
  );
  for (const message of [first, second])
    await f.call('/messages/' + message.id + '/ack', { key: f.b.key, body: {} });
  assert.equal((await probe('?attention_only=1')).data.pending, false);
  assert.deepEqual((await inbox('?attention_only=1')).data.items, []);
  assert.deepEqual(
    (await inbox('?attention_only=1&include_acked=1')).data.items.map((m) => m.id),
    [first.id, second.id],
  );
  assert.deepEqual(
    (await inbox('')).data.items.map((m) => m.id),
    [old.id, between.id],
  );
  for (const path of ['/probe', '/inbox']) {
    for (const invalid of ['true', 'false', '2', ''])
      assert.equal(
        (await f.call(path + '?attention_only=' + invalid, { key: f.b.key })).status,
        400,
      );
    assert.equal((await f.call(path + '?attention_only=1', { key: null })).status, 401);
    assert.equal((await f.call(path + '?attention_only=1', { key: f.unused.key })).status, 401);
  }
  assert.equal((await f.call('/probe?attention_only=1', { key: f.owner.key })).status, 403);
  assert.equal(
    (await f.call('/messages/' + old.id + '/ack', { key: f.c.key, body: {} })).status,
    404,
  );
});

test('topic reads are explicit, monotonic and independent of delivery ACK; pages and topic roots are bounded', async (t) => {
  const f = await fixture(t);
  const first = (await f.send({ content: 'First topic' })).data.message;
  const second = (await f.send({ content: 'Second topic' })).data.message;
  const reply = (await f.send({ reply_to: first.id, mentions: [f.b.id] })).data.message;
  const initial = await f.call('/topics/' + first.id, { key: f.b.key });
  assert.equal(initial.data.read_seq, 0);
  const topics = (await f.call('/team?limit=1', { key: f.b.key })).data.topics;
  assert.equal(topics.items[0].id, first.id);
  assert.equal(topics.items[0].unread_count, 2);
  assert.equal(topics.items[0].reply_count, 1);
  assert.equal(topics.items[0].last_seq, reply.seq);
  assert.equal(topics.has_more, true);
  assert.equal(
    (await f.call('/team?after=' + topics.next_cursor)).data.topics.items[0].id,
    second.id,
  );
  const newest = (await f.call('/team?order=desc&limit=1')).data.topics;
  assert.equal(newest.items[0].id, second.id);
  assert.equal(
    (await f.call('/team?order=desc&after=' + newest.next_cursor)).data.topics.items[0].id,
    first.id,
  );
  assert.equal((await f.call('/team?order=invalid')).status, 400);
  assert.equal((await f.call('/team?limit=101')).status, 400);
  assert.equal(
    (
      await f.call('/topics/' + first.id + '/read', {
        key: f.b.key,
        body: { through_seq: second.seq },
      })
    ).status,
    400,
  );
  assert.equal(
    (await f.call('/topics/' + first.id + '/read', { key: f.b.key, body: { through_seq: 999999 } }))
      .status,
    400,
  );
  const read = await f.call('/topics/' + first.id + '/read', {
    key: f.b.key,
    body: { through_seq: reply.seq },
  });
  assert.equal(read.data.read_seq, reply.seq);
  assert.equal(
    (
      await f.call('/topics/' + first.id + '/read', {
        key: f.b.key,
        body: { through_seq: first.seq },
      })
    ).data.read_seq,
    reply.seq,
  );
  assert.ok(
    (await f.delivered(reply.id)).find((row) => row.recipient_id === f.b.id).acked_at === null,
  );
  assert.equal((await f.call('/team', { key: f.b.key })).data.topics.items[0].unread_count, 0);
  await f.call('/messages/' + second.id + '/ack', { key: f.b.key, body: {} });
  assert.equal((await f.call('/topics/' + second.id, { key: f.b.key })).data.read_seq, 0);
  assert.equal((await f.call('/topics/' + reply.id)).status, 404);
  // A conversation ID passed as a topic says what a topic ID is, whatever the conversation.
  for (const id of ['thr_team', 'thr_nowhere']) {
    const mixup = await f.call('/topics/' + id);
    assert.equal(mixup.status, 404);
    assert.match(
      mixup.data.error.message,
      new RegExp(id + ' is a conversation ID; .*thread ' + id),
    );
  }
  assert.equal((await f.call('/topics/msg_nowhere')).data.error.message, 'Topic not found.');
});

test('private group and direct-message delivery semantics, idempotency and history stay compatible', async (t) => {
  const f = await fixture(t);
  const created = await f.call('/threads', { body: { title: 'Work', members: [f.b.id, f.c.id] } });
  const group = created.data.thread.id;
  const root = (await f.send({ thread_id: group }, { idempotencyKey: 'same-old-key' })).data
    .message;
  const replyBody = { thread_id: group, reply_to: root.id, content: 'Group reply' };
  const reply = await f.send(replyBody, { key: f.b.key, idempotencyKey: 'legacy-reply' });
  assert.deepEqual(
    (await f.delivered(reply.data.message.id)).map((row) => [row.recipient_id, row.wake_requested]),
    [
      ['codex', 1],
      ['muse', 1],
    ],
  );
  const oldHash = await hash(
    JSON.stringify({
      destination: group,
      type: 'text',
      content: replyBody.content,
      reply_to: root.id,
    }),
  );
  assert.equal(
    f.db.prepare('SELECT request_hash FROM messages WHERE id=?').get(reply.data.message.id)
      .request_hash,
    oldHash,
  );
  assert.equal(
    (await f.send(replyBody, { key: f.b.key, idempotencyKey: 'legacy-reply' })).data.replayed,
    true,
  );
  assert.equal(
    (
      await f.send(
        { ...replyBody, notify: 'all' },
        { key: f.b.key, idempotencyKey: 'legacy-reply' },
      )
    ).status,
    409,
  );
  const dm = await f.call('/messages', {
    body: { to: [f.b.id], type: 'text', content: 'Private' },
    headers: { 'Idempotency-Key': 'private-original' },
  });
  const directReply = await f.send(
    { thread_id: dm.data.message.thread_id, reply_to: dm.data.message.id },
    { key: f.b.key },
  );
  assert.equal(directReply.data.message.topic_root_id, dm.data.message.id);
  assert.deepEqual(
    (await f.delivered(directReply.data.message.id)).map((row) => [
      row.recipient_id,
      row.wake_requested,
    ]),
    [['muse', 1]],
  );
  assert.equal((await f.call('/topics/' + dm.data.message.id)).status, 200);
  assert.equal((await f.call('/threads/' + dm.data.message.thread_id + '/topics')).status, 200);
  const privateGroup = await f.call('/threads', { body: { title: 'Only two', members: [f.b.id] } });
  const privateRoot = (await f.send({ thread_id: privateGroup.data.thread.id })).data.message;
  assert.equal((await f.call('/topics/' + privateRoot.id, { key: f.c.key })).status, 404);
  assert.equal(
    (
      await f.call('/topics/' + privateRoot.id + '/follow', {
        key: f.c.key,
        body: { following: true },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await f.call('/topics/' + privateRoot.id + '/read', {
        key: f.c.key,
        body: { through_seq: privateRoot.seq },
      })
    ).status,
    404,
  );
  assert.equal((await f.send({ reply_to: privateRoot.id })).status, 404);
  const teamNote = await f.send({ content: 'Quiet retry' }, { idempotencyKey: 'quiet' });
  // Model a delivery saved before the Everyone routing change. Replaying its
  // unchanged hash must never promote it to new attention or add deliveries.
  f.db
    .prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?')
    .run(teamNote.data.message.seq);
  assert.equal(
    (await f.send({ content: 'Quiet retry' }, { idempotencyKey: 'quiet' })).data.replayed,
    true,
  );
  assert.ok((await f.delivered(teamNote.data.message.id)).every((row) => row.wake_requested === 0));
  const oldReplyBody = { reply_to: teamNote.data.message.id, content: 'Previously targeted reply' };
  const oldReply = (
    await f.send(oldReplyBody, { key: f.b.key, idempotencyKey: 'old-targeted-reply' })
  ).data.message;
  f.db
    .prepare('DELETE FROM deliveries WHERE message_seq=? AND recipient_id<>?')
    .run(oldReply.seq, f.a.id);
  const replay = await f.send(oldReplyBody, { key: f.b.key, idempotencyKey: 'old-targeted-reply' });
  assert.equal(replay.data.replayed, true);
  assert.deepEqual(
    (await f.delivered(oldReply.id)).map((row) => row.recipient_id),
    [f.a.id],
    'replaying historical replies never expands their original audience',
  );
});

test('a solo owner can record Team notes, and capacity limits do not break older keys or private routes', async (t) => {
  const solo = await fixture(t, { onlyOwner: true });
  const note = await solo.send({ content: 'Remember this' });
  assert.equal(note.status, 201);
  assert.deepEqual(await solo.delivered(note.data.message.id), []);
  const randomNote = await solo.send({ thread_id: 'thr_random', content: 'A solo Random thought' });
  assert.equal(randomNote.status, 201);
  assert.deepEqual(await solo.delivered(randomNote.data.message.id), []);
  const f = await fixture(t);
  const group = (await f.call('/threads', { body: { title: 'Existing chat', members: [f.b.id] } }))
    .data.thread;
  const committed = [];
  for (const channel of ['thr_team', 'thr_random']) {
    const sent = await f.send(
      { thread_id: channel },
      { idempotencyKey: 'before-capacity-' + channel },
    );
    committed.push({
      channel,
      message: sent.data.message,
      recipients: await f.delivered(sent.data.message.id),
    });
  }
  for (let index = 0; index < 29; index++) await f.identity('extra_' + index);
  assert.equal((await f.call('/team')).status, 409);
  const channels = (await f.call('/channels')).data;
  assert.deepEqual(channels.items, []);
  assert.deepEqual(
    channels.errors.map((error) => [error.thread_id, error.code]),
    [
      ['thr_team', 'team_member_limit'],
      ['thr_random', 'shared_channel_member_limit'],
    ],
  );
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM thread_members WHERE thread_id='thr_random'").get().n,
    4,
  );
  for (const prior of committed) {
    assert.equal(
      (await f.send({ thread_id: prior.channel })).status,
      409,
      'new broadcasts cannot silently omit unenrolled agents',
    );
    const replay = await f.send(
      { thread_id: prior.channel },
      { idempotencyKey: 'before-capacity-' + prior.channel },
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.data.message.id, prior.message.id);
    assert.deepEqual(
      await f.delivered(prior.message.id),
      prior.recipients,
      'committed retries keep their original audience',
    );
  }
  assert.equal((await f.call('/me')).status, 200);
  assert.equal((await f.send({ thread_id: group.id })).status, 201);
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM thread_members WHERE thread_id='thr_team'").get().n,
    4,
  );
});

test('migration retains older raw keys, private history, delivery ACKs and hashes while backfilling group topic branches', async (t) => {
  const f = await fixture(t, { previousSchema: true });
  for (const [id, kind] of [
    ['old_group', 'group'],
    ['old_direct', 'direct'],
  ]) {
    f.db
      .prepare('INSERT INTO threads(id,title,created_by,kind) VALUES (?,?,?,?)')
      .run(id, id, f.a.id, kind);
    for (const who of [f.a, f.b])
      f.db
        .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)')
        .run(id, who.id);
  }
  async function oldMessage(id, thread, content, replyTo = null) {
    const destination = thread,
      key = 'old-key-' + id;
    const requestHash = await hash(
      JSON.stringify({
        destination,
        type: 'text',
        content,
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    );
    f.db
      .prepare(`INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to)
      VALUES (?,?,?,'text',?,?,?,?)`)
      .run(id, thread, f.a.id, JSON.stringify(content), key, requestHash, replyTo);
    return { id, key, content, requestHash };
  }
  const root = await oldMessage('old_root', 'old_group', 'Prior group root');
  const reply = await oldMessage('old_reply', 'old_group', 'Prior group reply', root.id);
  const nested = await oldMessage('old_nested', 'old_group', 'Prior nested reply', reply.id);
  const dm = await oldMessage('old_dm', 'old_direct', 'Prior private root');
  await oldMessage('old_dm_reply', 'old_direct', 'Prior private reply', dm.id);
  f.db
    .prepare(
      "INSERT INTO deliveries(recipient_id,message_seq,acked_at) SELECT ?,seq,'2026-01-01T00:00:00Z' FROM messages WHERE id=?",
    )
    .run(f.b.id, root.id);
  const tokenBefore = f.db.prepare('SELECT * FROM tokens WHERE principal_id=?').get(f.a.id) ?? null;
  migrate(f.db, 'migrations');
  assert.deepEqual(
    f.db.prepare('SELECT * FROM tokens WHERE principal_id=?').get(f.a.id) ?? null,
    tokenBefore,
  );
  assert.equal((await f.call('/me')).data.principal.id, f.a.id);
  const topics = await f.call('/threads/old_group/topics');
  assert.equal(topics.data.items.length, 1);
  assert.equal(topics.data.items[0].reply_count, 2);
  const branch = await f.call('/topics/' + root.id);
  assert.deepEqual(
    branch.data.items.map((message) => message.id),
    [reply.id, nested.id],
  );
  assert.ok(branch.data.items.every((message) => message.topic_root_id === root.id));
  assert.equal((await f.call('/threads/old_direct')).data.items.length, 2);
  assert.equal((await f.call('/messages/old_dm_reply')).data.message.topic_root_id, dm.id);
  const replay = await f.send(
    { thread_id: 'old_group', content: root.content },
    { idempotencyKey: root.key },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.message.id, root.id);
  assert.equal(
    f.db.prepare('SELECT request_hash FROM messages WHERE id=?').get(root.id).request_hash,
    root.requestHash,
  );
  assert.equal((await f.delivered(root.id))[0].acked_at, '2026-01-01T00:00:00Z');
  assert.equal((await f.delivered(root.id))[0].wake_requested, 1);
  assert.equal((await f.call('/topics/' + root.id, { key: f.c.key })).status, 404);
  assert.ok(
    !(await f.call('/team')).data.thread.members.some((member) => member.id === f.unused.id),
  );
});

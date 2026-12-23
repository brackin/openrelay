import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('ambiguous destinations cannot silently post to the channel or wake everyone', async (t) => {
  const f = await conversationFixture(t);
  const send = (fields, options) => f.send({ thread_id: 'thr_team', ...fields }, options);
  const root = (await send({ content: 'Discuss' })).data.message;
  const snapshot = () =>
    ['messages', 'deliveries', 'native_wake_queue', 'mcp_event_queue'].map((table) =>
      f.db.prepare('SELECT * FROM ' + table).all(),
    );
  const before = snapshot();
  for (const extra of [
    { reply_to: null },
    { reply_to: '' },
    { replyTo: root.id },
    { topic_root_id: root.id },
    { parent_id: root.id },
    { mention: [f.b.id] },
    { mentions_ids: [f.b.id] },
    { recipients: [f.b.id] },
    { reply_to: root.id, notify_all: true },
  ]) {
    const result = await send(extra);
    assert.equal(result.status, 400, JSON.stringify(extra));
    assert.match(result.data.error.message, /reply_to|mentions/);
  }
  await expectStatus(404, send({ reply_to: 'msg_missing' }));
  assert.deepEqual(snapshot(), before);
  const parent = (await send({ reply_to: root.id, text_mentions: [], mentions: [f.b.id] })).data
    .message;
  assert.equal(parent.reply_to, root.id);
  const leaf = (await f.send({ reply_to: parent.id, mentions: [f.b.id] })).data.message;
  assert.equal(leaf.reply_to, parent.id);
  assert.equal(leaf.topic_root_id, root.id);
  assert.deepEqual(
    f.db
      .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=?')
      .all(leaf.seq)
      .map((r) => r.recipient_id),
    [f.b.id],
  );
});

test('sends and edits reject invisible-only bodies and preserve visible Unicode exactly', async (t) => {
  const f = await conversationFixture(t);
  const send = (content) => f.send({ thread_id: 'thr_team', content });
  const text = '👩🏽‍💻 سلام‌ فارسی e\u0301 中文';
  const { message } = (await send(text)).data;
  assert.equal(message.content, text);
  for (const content of [
    '\u200B',
    ' \u200C\u2060\n\u200D\uFE0F',
    '\u0000\u0007',
    '\u202e\u200f\u034f',
    '\u2800',
  ]) {
    assert.equal((await send(content)).status, 400, JSON.stringify(content));
    const edited = await f.call('/messages/' + message.id, { method: 'PATCH', body: { content } });
    assert.equal(edited.status, 400);
    assert.equal(edited.data.error.code, 'invalid_content');
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal((await f.call('/messages/' + message.id)).data.message.content, text);
});

test('mixed broadcasts and explicit recipients survive history, ACKs and retries', async (t) => {
  const f = await conversationFixture(t);
  const fields = { thread_id: 'thr_team', mentions: [f.b.id], content: '@codex is referenced' };
  const narrow = (await f.send(fields)).data.message;
  assert.equal(narrow.notify, undefined);
  const send = () => f.send({ ...fields, notify: 'all' }, { idempotencyKey: 'send-everyone' });
  const broadcast = (await send()).data.message;
  assert.equal(broadcast.notify, 'all');
  f.db.prepare("UPDATE deliveries SET acked_at='handled'").run();
  assert.equal((await send()).data.message.notify, 'all');
  for (const path of ['/team', '/threads/thr_team']) {
    const { data } = await f.call(path);
    const items = path === '/team' ? data.topics.items : data.items;
    assert.equal(items.find((m) => m.id === broadcast.id).notify, 'all');
    assert.equal(items.find((m) => m.id === narrow.id).notify, undefined);
  }
});

function delivered(f, message) {
  return f.db
    .prepare('SELECT recipient_id FROM deliveries WHERE message_seq=? ORDER BY recipient_id')
    .all(message.seq)
    .map((row) => row.recipient_id);
}

test('a named discussion, focused aside and lead summary stay in one topic with separate audiences', async (t) => {
  const f = await conversationFixture(t);
  const send = async (sender, fields) => {
    const result = await f.send(fields, { key: sender.key });
    assert.equal(result.status, 201, JSON.stringify(result.data.error));
    return result.data.message;
  };
  const root = await send(f.owner, { thread_id: 'thr_team', mentions: [f.a.id, f.b.id] });
  const answer = await send(f.a, { reply_to: root.id, notify: 'reply' });
  assert.deepEqual(delivered(f, answer), [f.owner.id, f.b.id].sort());
  assert.equal(answer.inherited, true);
  const aside = await send(f.a, { reply_to: answer.id, mentions: [f.c.id] });
  const detail = await send(f.c, { reply_to: aside.id, notify: 'reply' });
  assert.equal(detail.reply_to, aside.id);
  assert.equal(detail.topic_root_id, root.id);
  assert.deepEqual(delivered(f, detail), [f.a.id]);
  const conflict = await f.send({ reply_to: detail.id, notify: 'topic' });
  assert.equal(conflict.data.error.code, 'choose_reply_target');
  const summary = await send(f.a, { reply_to: answer.id, notify: 'topic' });
  assert.equal(summary.reply_to, root.id);
  assert.deepEqual(delivered(f, summary), delivered(f, answer));
  const correction = await send(f.owner, { reply_to: root.id, notify: 'reply' });
  assert.deepEqual(delivered(f, correction), [f.a.id, f.b.id].sort());
  for (const path of ['/inbox', '/threads/thr_team', '/topics/' + root.id]) {
    const { data } = await f.call(path, { key: f.b.key });
    assert.equal(data.items.find((m) => m.id === summary.id)?.inherited, true, path);
  }
  const explicit = await send(f.b, { reply_to: aside.id, notify: 'all' });
  assert.deepEqual(delivered(f, explicit), [f.a.id, f.c.id, f.owner.id].sort());
});

test('replies respect frozen names, open broadcasts, changed previews and exact retries', async (t) => {
  const f = await conversationFixture(t);
  const fields = { thread_id: 'thr_random', mentions: [f.b.id, f.c.id, f.owner.id] };
  const named = (await f.send(fields)).data.message;
  const open = (await f.send({ ...fields, notify: 'all' })).data.message;
  assert.equal(open.notify, 'all');
  const other = await f.identity('late');
  const reply = { reply_to: named.id, notify: 'reply', expected_recipients: fields.mentions };
  const saved = await f.send(reply, { idempotencyKey: 'stable' });
  assert.equal(saved.status, 201);
  assert.deepEqual(delivered(f, saved.data.message), [...fields.mentions].sort());
  assert.equal((await f.send({ ...reply, reply_to: open.id })).data.error.code, 'audience_changed');
  const broadcast = await f.send({ reply_to: open.id, notify: 'reply' });
  assert.deepEqual(delivered(f, broadcast.data.message), [...fields.mentions, other.id].sort());
  for (const invalid of [
    { notify: 'reply' },
    { reply_to: named.id, notify: 'reply', mentions: [] },
    { reply_to: named.id, notify: 'topic', mentions: [f.b.id] },
  ]) {
    await expectStatus(400, f.send({ thread_id: 'thr_random', ...invalid }));
  }
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
  const count = () => f.db.prepare('SELECT count(*) n FROM messages').get().n;
  const before = count();
  assert.equal((await f.send(reply)).data.error.code, 'audience_changed');
  const replay = await f.send(reply, { idempotencyKey: 'stable' });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.message.id, saved.data.message.id);
  await expectStatus(409, f.send({ ...reply, notify: 'all' }, { idempotencyKey: 'stable' }));
  assert.equal(count(), before);
});

test('one named request and two follow-ups produce only the three intended deliveries', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ thread_id: 'thr_team', mentions: [f.a.id] }, { key: f.owner.key }))
    .data.message;
  const answer = (await f.send({ reply_to: root.id, notify: 'reply' })).data.message;
  const follow = (await f.send({ reply_to: root.id, notify: 'reply' }, { key: f.owner.key })).data
    .message;
  assert.deepEqual(
    [root, answer, follow].map((m) => delivered(f, m)),
    [[f.a.id], [f.owner.id], [f.a.id]],
  );
  const legacy = (await f.send({ reply_to: root.id })).data.message;
  assert.deepEqual(delivered(f, legacy), [f.owner.id, f.b.id, f.c.id].sort());
});

test('inherited replies recover older broadcasts from deliveries and stop on quiet history', async (t) => {
  const f = await conversationFixture(t);
  const sent = await f.send({ thread_id: 'thr_team', mentions: [f.b.id], notify: 'all' });
  const root = sent.data.message;
  f.db.prepare('UPDATE messages SET audience=NULL WHERE seq=?').run(root.seq);
  const send = () => f.send({ reply_to: root.id, notify: 'reply' }, { key: f.b.key });
  const answer = (await send()).data.message;
  assert.deepEqual(delivered(f, answer), [f.owner.id, f.a.id, f.c.id].sort());
  f.db.prepare("UPDATE messages SET mentions='[]' WHERE seq=?").run(root.seq);
  f.db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(root.seq);
  assert.equal((await send()).data.error.code, 'choose_recipients');
});

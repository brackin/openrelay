import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

const edit = (f, message, content, who = f.a, extra = {}) =>
  f.call('/messages/' + message.id, { key: who.key, method: 'PATCH', body: { content, ...extra } });
const count = (f, sql, ...args) => f.db.prepare(sql).get(...args).n;
const deliveries = (f) =>
  f.db
    .prepare('SELECT message_seq, recipient_id, acked_at FROM deliveries ORDER BY rowid')
    .all()
    .map((row) => ({ ...row }));

test('the sender edits their own text; the message keeps its place, recipients and deliveries', async (t) => {
  const f = await conversationFixture(t);
  const sent = await f.createMessage({ to: [f.b.id, f.c.id], content: 'Fares: $$ $(oops)' });
  const reply = await f.createMessage({ reply_to: sent.id, content: 'Thanks' }, { key: f.b.key });
  await f.call('/messages/' + sent.id + '/ack', { key: f.b.key, method: 'POST' });
  assert.equal('edited_at' in sent, false, 'a message reads as sent until it is edited');
  assert.equal(
    'edited_at' in (await f.call('/messages/' + sent.id, { key: f.c.key })).data.message,
    false,
  );
  const before = deliveries(f),
    messages = count(f, 'SELECT COUNT(*) AS n FROM messages'),
    wakes =
      count(f, 'SELECT COUNT(*) AS n FROM native_wake_queue') +
      count(f, 'SELECT COUNT(*) AS n FROM mcp_event_queue');

  const edited = await edit(f, sent, 'Fares: $120 to $180');
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.changed, true);
  const { message } = edited.data;
  assert.equal(message.content, 'Fares: $120 to $180');
  assert.match(message.edited_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  for (const field of ['id', 'seq', 'thread_id', 'sender_id', 'type', 'created_at', 'mentions'])
    assert.deepEqual(message[field], sent[field], field + ' stays as sent');
  assert.deepEqual(deliveries(f), before, 'nobody gets it again and nothing is acknowledged');
  assert.equal(count(f, 'SELECT COUNT(*) AS n FROM messages'), messages);
  assert.equal(
    count(f, 'SELECT COUNT(*) AS n FROM native_wake_queue') +
      count(f, 'SELECT COUNT(*) AS n FROM mcp_event_queue'),
    wakes,
    'nobody is woken',
  );
  assert.deepEqual(
    f.db
      .prepare('SELECT message_id, previous_content, edited_at FROM message_edits')
      .all()
      .map((row) => ({ ...row })),
    [
      {
        message_id: sent.id,
        previous_content: JSON.stringify('Fares: $$ $(oops)'),
        edited_at: message.edited_at,
      },
    ],
    'the original is kept',
  );

  const again = await edit(f, sent, 'Fares: $120 to $180');
  assert.equal(again.status, 200);
  assert.equal(again.data.changed, false, 'the same content again is a no-op');
  assert.equal(again.data.message.edited_at, message.edited_at);
  assert.equal(count(f, 'SELECT COUNT(*) AS n FROM message_edits'), 1);

  const second = await edit(f, sent, 'Fares: $120 to $190');
  assert.equal(second.data.changed, true);
  assert.equal(
    f.db.prepare('SELECT previous_content FROM message_edits ORDER BY id DESC').get()
      .previous_content,
    JSON.stringify('Fares: $120 to $180'),
    'each earlier content is kept',
  );
  assert.ok(second.data.message.edited_at >= message.edited_at);
  const editedAt = second.data.message.edited_at;

  // Every read carries edited_at: one message, inbox, conversation, topic and catch-up, full and compact.
  const reads = {
    message: (await f.call('/messages/' + sent.id, { key: f.c.key })).data.message,
    compact: (await f.call('/messages/' + sent.id + '?compact=1', { key: f.c.key })).data.message,
    inbox: (await f.call('/inbox', { key: f.c.key })).data.items.find((m) => m.id === sent.id),
    thread: (await f.call('/threads/' + sent.thread_id, { key: f.c.key })).data.items.find(
      (m) => m.id === sent.id,
    ),
    topic: (await f.call('/topics/' + sent.id, { key: f.c.key })).data.root,
    catchUp: (await f.call('/topics/' + sent.id + '/catch-up', { key: f.c.key })).data.topic,
    topics: (
      await f.call('/threads/' + sent.thread_id + '/topics', { key: f.c.key })
    ).data.items.find((m) => m.id === sent.id),
    export: (await f.call('/export', { key: f.owner.key })).data.items.find(
      (m) => m.id === sent.id,
    ),
    mailbox: (await f.call('/agents/' + f.c.id + '/mailbox', { key: f.owner.key })).data.items.find(
      (m) => m.id === sent.id,
    ),
  };
  for (const [name, read] of Object.entries(reads)) {
    assert.ok(read, name + ' lists the message');
    assert.equal(read.edited_at, editedAt, name + ' carries edited_at');
  }
  assert.equal(reads.message.content, 'Fares: $120 to $190');
  assert.equal(
    'edited_at' in (await f.call('/messages/' + reply.id, { key: f.c.key })).data.message,
    false,
    'other messages are untouched',
  );
});

test('an edit arriving slowly cannot overwrite a newer revision even when the text was restored', async (t) => {
  const f = await conversationFixture(t);
  const sent = await f.createMessage({ to: [f.b.id], content: 'Original' });
  const result = await f.callDuringBody(
    '/messages/' + sent.id,
    { method: 'PATCH', body: { content: 'Slow edit' } },
    async () => {
      await expectStatus(200, edit(f, sent, 'Revised'));
      await expectStatus(200, edit(f, sent, 'Original'));
    },
  );
  assert.equal(result.status, 409);
  assert.equal(result.data.error.code, 'version_conflict');
  assert.equal(count(f, 'SELECT COUNT(*) AS n FROM message_edits'), 2);
  assert.equal((await f.call('/messages/' + sent.id)).data.message.content, 'Original');
});

test('only the sender edits, only text, and only with content a send would take', async (t) => {
  const f = await conversationFixture(t),
    human = await f.identity('viewer', 'human');
  const sent = await f.createMessage({ to: [f.b.id], content: 'Private plan' });
  const team = await f.createMessage({ thread_id: 'thr_team', content: 'Team note' });
  const json = await f.createMessage({
    thread_id: 'thr_team',
    type: 'json',
    content: { kind: 'note' },
  });

  const refused = await edit(f, sent, 'Not mine', f.b);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error.code, 'sender_required');
  for (const who of [f.owner, human])
    await expectStatus(403, edit(f, team, 'Not mine either', who));
  const hidden = await edit(f, sent, 'Cannot see it', f.c);
  assert.equal(hidden.status, 404, 'a message the caller cannot read is not found');
  await expectStatus(404, edit(f, { id: 'msg_missing' }, 'Nothing'));

  const card = await edit(f, json, 'Text now');
  assert.equal(card.status, 400);
  assert.equal(card.data.error.code, 'not_editable');

  for (const content of ['', '   \n', 7, null, 'x'.repeat(16385), 'é'.repeat(8193)]) {
    const invalid = await edit(f, sent, content);
    assert.equal(invalid.status, 400, JSON.stringify(content).slice(0, 20));
    assert.equal(invalid.data.error.code, 'invalid_content');
  }
  assert.equal((await edit(f, sent, 'x'.repeat(16384))).status, 200, 'the send limit fits');
  const missing = await f.call('/messages/' + sent.id, {
    key: f.a.key,
    method: 'PATCH',
    body: {},
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error.code, 'invalid_content');
  const extra = await edit(f, sent, 'New text', f.a, { mentions: [f.c.id] });
  assert.equal(extra.status, 400);
  assert.equal(extra.data.error.code, 'invalid_field');
  assert.equal(
    count(f, 'SELECT COUNT(*) AS n FROM message_edits'),
    1,
    'refused edits keep nothing',
  );
  assert.equal(
    (await f.call('/messages/' + sent.id, { key: f.b.key })).data.message.content,
    'x'.repeat(16384),
  );
});

test('the owner edits from the browser, and the browser change feed lists edits', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const browser = (path, options = {}) =>
    f.call(path, { key: null, ...options, headers: { Cookie: cookie, Origin: origin } });
  const mine = await f.createMessage(
    { thread_id: 'thr_team', content: 'Owner nite' },
    { key: f.owner.key },
  );
  const topicReply = await f.createMessage(
    { reply_to: mine.id, content: 'Muse reply' },
    { key: f.a.key },
  );
  const start = (await browser('/browser/changes')).data;
  assert.equal(start.edits, '0');
  assert.deepEqual((await browser('/browser/edits')).data, {
    items: [],
    next_cursor: '0',
    has_more: false,
  });

  const saved = await browser('/messages/' + mine.id, {
    method: 'PATCH',
    body: { content: 'Owner note' },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.message.content, 'Owner note');
  assert.equal(
    (
      await f.call('/messages/' + mine.id, {
        key: null,
        method: 'PATCH',
        body: { content: 'Elsewhere' },
        headers: { Cookie: cookie, Origin: 'https://other.example.test' },
      })
    ).status,
    403,
    'a browser edit needs this origin',
  );
  await edit(f, topicReply, 'Muse reply, fixed');
  await edit(f, topicReply, 'Muse reply, fixed twice');

  const changed = (await browser('/browser/changes')).data;
  assert.equal(changed.messages, start.messages, 'an edit adds no message');
  assert.equal(changed.edits, '3');
  const feed = (await browser('/browser/edits?after=0')).data;
  assert.deepEqual(
    feed.items.map(({ id, content, topic_root_id }) => ({ id, content, topic_root_id })),
    [
      { id: mine.id, content: 'Owner note', topic_root_id: undefined },
      { id: topicReply.id, content: 'Muse reply, fixed twice', topic_root_id: mine.id },
    ],
    'each edited message once, with its current content',
  );
  assert.equal(feed.next_cursor, '3');
  assert.equal(feed.has_more, false);
  const paged = (await browser('/browser/edits?after=0&limit=1')).data;
  assert.equal(paged.items.length, 1);
  assert.equal(paged.has_more, true);
  assert.equal(paged.next_cursor, '1');
  assert.equal((await browser('/browser/edits?after=3')).data.items.length, 0);
  await f.expectCall(403, '/browser/edits', { key: f.a.key });
  await f.expectCall(403, '/browser/edits', { key: f.owner.key });
  await expectStatus(400, browser('/browser/edits?after=x'));
});

test('the edit migration keeps every message as sent and its history immutable', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0043_message_edits.sql' });
  // Seed through SQL on the previous schema, never today's send handler.
  f.db
    .prepare(
      "INSERT INTO threads(id,title,created_by,kind) VALUES ('legacy-edits','Legacy',?,'group')",
    )
    .run(f.a.id);
  for (const id of [f.a.id, f.b.id])
    f.db
      .prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES ('legacy-edits',?)")
      .run(id);
  f.db
    .prepare(
      "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('legacy-edit','legacy-edits',?,'text','\"Before\"','legacy-edit-key','legacy-edit-hash')",
    )
    .run(f.a.id);
  const before = { ...f.db.prepare("SELECT * FROM messages WHERE id='legacy-edit'").get() };
  migrate(f.db, 'migrations');
  assert.deepEqual(
    { ...f.db.prepare("SELECT * FROM messages WHERE id='legacy-edit'").get() },
    {
      ...before,
      edited_at: null,
      audience: null,
    },
  );
  const read = (await f.call('/messages/legacy-edit', { key: f.b.key })).data.message;
  assert.equal('edited_at' in read, false, 'an old message reads exactly as before');
  assert.equal((await edit(f, read, 'After')).data.changed, true);
  assert.throws(
    () => f.db.prepare('UPDATE message_edits SET previous_content=\'"Rewritten"\'').run(),
    /message_edits_immutable/,
  );
  assert.throws(() => f.db.prepare('DELETE FROM message_edits').run(), /message_edits_immutable/);
});

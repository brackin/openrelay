// Conversation counts on existing databases and through live write paths.
import assert from 'node:assert/strict';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { expectStatus } from '../../helpers/http.mjs';
import { copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrate } from '../../../server/sqlite.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('sender index backfills retained message counts after later migrations already ran', async (t) => {
  const { db } = await conversationFixture(t, { beforeMigration: '0041' });
  const directory = await tempDirectory(t, 'thread-counts-');
  for (const name of await readdir('migrations'))
    if (/^004[234]_/.test(name)) await copyFile(join('migrations', name), join(directory, name));
  migrate(db, directory);
  db.exec(`
    INSERT INTO threads(id,title,created_by,message_count,last_message_seq)
      VALUES ('old','Older conversation','owner',99,2), ('empty','Empty','owner',9,NULL);
    INSERT INTO thread_members SELECT 'old',id FROM principals;
    INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash,reply_to,topic_root_id)
      VALUES (1,'root','old','owner','text','"first"','one','hash1',NULL,NULL),
        (2,'reply','old','muse','text','"second"','two','hash2','root','root');
    INSERT INTO deliveries(recipient_id,message_seq,acked_at) VALUES ('muse',1,'ack');
    INSERT INTO message_reads(principal_id,message_seq) VALUES ('muse',1);
    INSERT INTO browser_message_reads(principal_id,message_seq) VALUES ('owner',2);
    INSERT INTO owner_questions(topic_root_id,question,asked_by,asked_at) VALUES ('root','Which?','muse','now');
  `);
  const snapshot = () =>
    ['messages', 'deliveries', 'message_reads', 'browser_message_reads', 'owner_questions'].map(
      (table) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all(),
    );
  const before = snapshot();
  for (const message of before[0]) message.audience = null;
  for (const delivery of before[1]) delivery.settled = 0;
  migrate(db, 'migrations');
  migrate(db, 'migrations');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(
    db
      .prepare('SELECT id,message_count,last_message_seq FROM threads ORDER BY id')
      .all()
      .map((row) => [row.id, row.message_count, row.last_message_seq]),
    [
      ['empty', 0, null],
      ['old', 2, 2],
    ],
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('conversation totals and indexed sender counts include replies and task cards exactly once', async (t) => {
  const { db, call, send, b } = await conversationFixture(t);
  const root = () => send({ thread_id: 'thr_team' }, { idempotencyKey: 'first' });
  const first = (await root()).data.message;
  await expectStatus(200, root());
  await expectStatus(201, send({ reply_to: first.id }, { key: b.key }));
  await expectStatus(
    200,
    call('/messages/' + first.id, { method: 'PATCH', body: { content: 'Changed' } }),
  );
  await expectStatus(201, send({ to: [b.id] }));
  const task = {
    title: 'Count this card once',
    thread_id: 'thr_team',
    post_to_chat: {},
    idempotency_key: 'one-card',
  };
  await expectStatus(201, call('/tasks', { body: task }));
  assert.equal((await call('/tasks', { body: task })).data.replayed, true);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => {
    if (sql.includes("'sent_count'"))
      plans.push(
        prepare('EXPLAIN QUERY PLAN ' + sql)
          .all()
          .map((row) => row.detail),
      );
    return prepare(sql);
  };
  const { status, data } = await call('/threads?sort=activity&order=desc');
  assert.equal(status, 200);
  assert.equal(data.items.find((item) => item.id === 'thr_team').message_count, 3);
  assert.equal(data.items.find((item) => item.id === 'thr_random').message_count, 0);
  const count = prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id=?');
  const sent = prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND sender_id=?');
  for (const thread of data.items) {
    assert.equal(thread.message_count, count.get(thread.id).n);
    for (const person of thread.participants)
      assert.equal(person.sent_count, sent.get(thread.id, person.id).n);
  }
  assert.equal(plans.length, 1);
  assert.match(
    plans[0].join('\n'),
    /USING COVERING INDEX messages_thread_sender \(thread_id=\? AND sender_id=\?\)/,
  );
  assert.doesNotMatch(
    plans[0].join('\n'),
    /USING COVERING INDEX messages_thread(?:_sender)? \(thread_id=\?\)/,
  );
});

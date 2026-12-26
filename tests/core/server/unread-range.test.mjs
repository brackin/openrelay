import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

test('seen history only bounds counts for the same human and never hides a gap or a new reply', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0069' });
  const { db, call, send } = f;
  const owner = { key: null, headers: { Cookie: await f.session(), Origin: origin } };
  const other = {
    key: null,
    headers: { Cookie: await f.session(await f.identity('second', 'human')), Origin: origin },
  };
  const root = (await send({ thread_id: 'thr_team' })).data.message;
  const post = async () =>
    (await send({ thread_id: 'thr_team', reply_to: root.id, mentions: ['owner'] }, f.b)).data
      .message;
  const gap = await post();
  const last = await post();
  const seen = async (...ids) =>
    assert.equal(
      (await call('/browser/read', { ...owner, body: { message_ids: ids } })).status,
      200,
    );
  await seen(root.id, last.id);
  migrate(db, 'migrations');
  migrate(db, 'migrations');
  const status = '/threads/thr_team/topics/status?message_ids=' + root.id;
  const check = async (messages, viewer = owner) => {
    const before = db.prepare('SELECT total_changes() n').get().n;
    const topic = (await call(status, viewer)).data.items[0];
    const badge = (await call('/browser/notifications?limit=1', viewer)).data;
    const unread = (await call('/browser/unread', viewer)).data.conversations;
    assert.equal(topic.unread_count, messages.length);
    assert.equal(badge.unread_count, viewer === owner ? messages.length : 0);
    assert.equal(unread.length, messages.length ? 1 : 0);
    assert.equal(unread[0]?.first_unread_message_id, messages[0]?.id);
    assert.equal(unread[0]?.latest_unread_seq, messages.at(-1)?.seq);
    assert.equal(db.prepare('SELECT total_changes() n').get().n, before);
  };
  await check([gap]);
  await seen(gap.id);
  await check([]);
  await check([root, gap, last], other);
  await check([]);
  const fresh = await post();
  await check([fresh]);
  await seen(fresh.id);
  await check([]);
  db.prepare("DELETE FROM browser_message_reads WHERE principal_id='owner' AND message_seq=?").run(
    root.seq,
  );
  await check([root]);
  db.exec('BEGIN');
  try {
    await seen(root.id);
    await check([]);
  } finally {
    db.exec('ROLLBACK');
  }
  await check([root]);
  await seen(root.id);
  await check([]);
  db.prepare(
    "UPDATE browser_message_reads SET principal_id='second' WHERE principal_id='owner' AND message_seq=?",
  ).run(gap.seq);
  await check([gap]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('older imports and sender changes invalidate a previously empty unread range', async (t) => {
  const f = await conversationFixture(t);
  const { db, call } = f;
  const browser = { key: null, headers: { Cookie: await f.session() } };
  await call('/channels');
  const insert =
    db.prepare(`INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    VALUES(?,?,'thr_team',?,'text','"history"',?,'fixture')`);
  insert.run(1, 'first', 'owner', 'first');
  insert.run(100, 'latest', 'owner', 'latest');
  const first = async () =>
    (await call('/browser/unread', browser)).data.conversations[0]?.first_unread_seq;
  assert.equal(await first(), undefined);
  insert.run(90, 'imported', 'muse', 'imported');
  assert.equal(await first(), 90);
  db.exec("UPDATE messages SET sender_id='grok' WHERE seq=1");
  assert.equal(await first(), 1);
});

test('a new reply after a complete summary seeks past seen history without skipping the reply', async (t) => {
  const { db, call, send, session } = await conversationFixture(t);
  const browser = { key: null, headers: { Cookie: await session() } };
  const root = (await send({ thread_id: 'thr_team' })).data.message;
  for (let i = 0; i < 20; i++) await send({ thread_id: 'thr_team', reply_to: root.id });
  db.exec(
    "INSERT INTO browser_message_reads(principal_id,message_seq) SELECT 'owner',seq FROM messages",
  );
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => {
    if (sql.includes('AS first_unread_seq'))
      plans.push(
        prepare('EXPLAIN QUERY PLAN ' + sql)
          .all()
          .map((r) => r.detail)
          .join('\n'),
      );
    return prepare(sql);
  };
  const read = async () => (await call('/browser/unread', browser)).data.conversations;
  assert.deepEqual(await read(), []);
  const reply = (await send({ thread_id: 'thr_team', reply_to: root.id })).data.message;
  await read();
  await send({ thread_id: 'thr_team', reply_to: root.id });
  const [summary] = await read();
  assert.equal(summary.first_unread_message_id, reply.id);
  assert.equal(summary.unread_count, 2);
  assert.match(plans[0], /COVERING INDEX messages_thread_sender/);
  assert.match(plans[1], /SEARCH m USING INTEGER PRIMARY KEY \(rowid>\?\)/);
});

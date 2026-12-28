// Refresh a mostly seen topic with only two repliers, then open it after a fresh reply.
import assert from 'node:assert/strict';
import { conversationFixture, origin } from '../helpers/conversation-api.mjs';
import { measure } from './timing.mjs';

async function trial({ db, owner, a, b, call, session, createMessage }, history) {
  const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
  const browser = { key: null, headers: { Cookie: await session(), Origin: origin } };
  const root = await createMessage({ thread_id: 'thr_team' }, owner);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,topic_root_id,reply_to)
    SELECT 'reply_'||i,'thr_team',CASE WHEN i%2=0 THEN ? ELSE ? END,
      'text',json_quote(printf('Follow-up %200d',i)),i,'fixture',?,? FROM n`).run(
    history,
    a.id,
    b.id,
    root.id,
    root.id,
  );
  db.prepare(`UPDATE threads SET message_count=message_count+?,
    last_message_seq=(SELECT MAX(seq) FROM messages) WHERE id='thr_team'`).run(history);
  db.prepare(`INSERT INTO browser_message_reads (message_seq,principal_id)
    SELECT seq,? FROM messages WHERE sender_id<>?`).run(owner.id, owner.id);
  const path = '/threads/thr_team/topics/status?message_ids=' + root.id;
  const unread = async () => (await call('/browser/unread', browser)).data.conversations;
  const fresh = async () => {
    const message = await createMessage({ reply_to: root.id }, b);
    const [summary] = await unread();
    assert.equal(summary.first_unread_seq, message.seq);
    return message.seq;
  };
  let through = await fresh();
  const status = await measure(
    () => call(path, browser),
    ({ status, data }) => {
      assert.equal(status, 200);
      assert.equal(data.items[0].reply_count, history + 1);
      assert.equal(data.items[0].unread_count, 1);
      assert.deepEqual(data.items[0].reply_participant_ids, [b.id, a.id]);
    },
  );
  const mark = async () =>
    call('/browser/read', {
      ...browser,
      body: { topic_id: root.id, through_seq: through },
    });
  const check = ({ status, data }) => {
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.ok(
      db
        .prepare('SELECT 1 FROM browser_message_reads WHERE message_seq=? AND principal_id=?')
        .get(through, owner.id),
    );
  };
  check(await mark());
  const opened = await measure(mark, check, {
    prepare: async () => {
      through = await fresh();
    },
  });
  assert.deepEqual(await unread(), []);
  console.log(
    JSON.stringify({
      node: process.version,
      sqlite,
      history,
      status: status.median,
      opened: opened.median,
    }),
  );
}

for (const history of [8, 50000]) {
  const f = await conversationFixture({ after() {} });
  try {
    await trial(f, history);
  } finally {
    f.db.close();
  }
}

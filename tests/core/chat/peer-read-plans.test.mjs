// Read real topic and thread pages to cover the peer receipt summaries and their query plans.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

test('topic peers use indexed root and reply reads with independent time and sequence maxima', async (t) => {
  const { db, send, call, a, b, owner } = await conversationFixture(t);
  const post = async (body) => (await send(body, { key: owner.key })).data.message;
  const root = await post({ thread_id: 'thr_team' });
  const reply = await post({ reply_to: root.id });
  const later = await post({ thread_id: 'thr_team' });
  const privateMessage = await post({ to: [b.id] });
  const record = db.prepare(
    'INSERT INTO message_reads(message_seq,principal_id,read_at) VALUES (?,?,?)',
  );
  const latestTime = '2026-09-10T12:00:00.000Z';
  record.run(reply.seq, b.id, '2026-09-08T12:00:00.000Z');
  record.run(root.seq, b.id, latestTime);
  record.run(later.seq, b.id, '2026-09-09T12:00:00.000Z');
  record.run(privateMessage.seq, b.id, '2026-09-11T12:00:00.000Z');
  record.run(reply.seq, a.id, latestTime);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => {
    if (sql.includes('AS last_read_seq'))
      plans.push(
        prepare('EXPLAIN QUERY PLAN ' + sql)
          .all()
          .map((row) => row.detail)
          .join('\n'),
      );
    return prepare(sql);
  };
  const peer = { principal_id: b.id, name: b.id, last_read_at: latestTime };
  const topic = await call('/topics/' + root.id + '?compact=1&limit=1');
  assert.deepEqual(topic.data.peer_reads, [{ ...peer, last_read_seq: reply.seq }]);
  assert.equal(plans.length, 1);
  assert.match(plans[0], /USING (?:COVERING )?INDEX messages_topic \(topic_root_id=\?\)/);
  assert.doesNotMatch(
    plans[0],
    /USING (?:COVERING )?INDEX messages_thread(?:_sender)? \(thread_id=\?\)/,
  );
  const again = await call('/topics/' + root.id + '?compact=1&limit=1');
  assert.deepEqual(again.data.peer_reads, topic.data.peer_reads);
  db.prepare('UPDATE principals SET name=? WHERE id=?').run('Renamed', b.id);
  const changed = await call('/topics/' + root.id + '?compact=1&limit=1');
  assert.deepEqual(changed.data.peer_reads, [
    { ...peer, name: 'Renamed', last_read_seq: reply.seq },
  ]);
  const other = await call('/topics/' + root.id + '?compact=1&limit=1', { key: b.key });
  assert.deepEqual(
    other.data.peer_reads.map((row) => row.principal_id),
    [a.id],
  );
  const thread = await call('/threads/thr_team?limit=1');
  assert.deepEqual(thread.data.peer_reads, [
    { ...peer, name: 'Renamed', last_read_seq: later.seq },
  ]);
  assert.equal((await call('/topics/' + privateMessage.id)).status, 404);
});

test('inactive readers are excluded before the twenty-peer limit with deterministic ties', async (t) => {
  const { db, send, call, identity, b } = await conversationFixture(t);
  const ids = Array.from({ length: 22 }, (_, i) => 'reader_' + String(i).padStart(2, '0'));
  for (const id of ids) await identity(id);
  const root = (await send({ thread_id: 'thr_team' })).data.message;
  const reply = (await send({ reply_to: root.id })).data.message;
  const record = db.prepare('INSERT INTO message_reads(message_seq,principal_id) VALUES (?,?)');
  for (const id of ids) record.run(root.seq, id);
  record.run(reply.seq, ids[0]);
  db.prepare('UPDATE principals SET active=0 WHERE id=?').run(ids[0]);
  for (const path of ['/topics/' + root.id, '/threads/thr_team']) {
    const { status, data } = await call(path, { key: b.key });
    assert.equal(status, 200);
    assert.deepEqual(
      data.peer_reads.map((row) => row.principal_id),
      ids.slice(1, 21),
    );
  }
});

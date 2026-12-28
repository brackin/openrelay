// Read real topic and thread pages to cover the peer receipt summaries and their query plans.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';

test('topic peers use indexed root and reply reads with independent time and sequence maxima', async (t) => {
  const { db, createMessage, call, a, b, owner } = await conversationFixture(t);
  const post = (body) => createMessage(body, { key: owner.key });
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
  const plans = capturePlans(db, (sql) => sql.includes('topic_peer_reads'));
  const peer = { principal_id: b.id, name: b.id, last_read_at: latestTime };
  const topicPeers = async (viewer) =>
    (await call('/topics/' + root.id + '?compact=1&limit=1', viewer)).data.peer_reads;
  assert.deepEqual(await topicPeers(), [{ ...peer, last_read_seq: reply.seq }]);
  assert.equal(plans.length, 1);
  assert.match(
    plans[0],
    /USING INDEX topic_peer_reads_order \(thread_id=\? AND topic_root_id=\?\)/,
  );
  assert.doesNotMatch(plans[0], /SCAN|TEMP B-TREE|messages_thread|message_reads/);
  db.prepare('UPDATE principals SET name=? WHERE id=?').run('Renamed', b.id);
  assert.deepEqual(await topicPeers(), [{ ...peer, name: 'Renamed', last_read_seq: reply.seq }]);
  assert.deepEqual(
    (await topicPeers(b)).map((row) => row.principal_id),
    [a.id],
  );
  const thread = await call('/threads/thr_team?limit=1');
  assert.deepEqual(thread.data.peer_reads, [
    { ...peer, name: 'Renamed', last_read_seq: later.seq },
  ]);
  assert.equal((await call('/topics/' + privateMessage.id)).status, 404);

  const corrected = '2026-09-12T12:00:00.000Z';
  db.prepare('UPDATE message_reads SET read_at=? WHERE message_seq=? AND principal_id=?').run(
    corrected,
    reply.seq,
    b.id,
  );
  assert.equal((await topicPeers())[0].last_read_at, corrected);
  db.prepare('DELETE FROM message_reads WHERE principal_id=?').run(b.id);
  assert.deepEqual(await topicPeers(), []);
});

test('inactive readers are excluded before the twenty-peer limit with deterministic ties', async (t) => {
  const { db, createMessage, call, identity, b } = await conversationFixture(t);
  const ids = Array.from({ length: 22 }, (_, i) => 'reader_' + String(i).padStart(2, '0'));
  for (const id of ids) await identity(id);
  const root = await createMessage({ thread_id: 'thr_team' });
  const reply = await createMessage({ reply_to: root.id });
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

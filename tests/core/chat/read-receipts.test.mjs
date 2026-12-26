import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, origin, seedLegacyDirect } from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

async function fixture(t, { previousSchema = false } = {}) {
  const f = await conversationFixture(t, { beforeMigration: previousSchema ? '0024' : undefined });
  function send(body = {}, key = f.owner.key) {
    return f.createMessage({ thread_id: 'thr_team', ...body }, { key });
  }
  const readers = async (message) =>
    (await f.call('/messages/' + message.id + '/receipts', { key: f.owner.key })).data;
  const recorded = async () =>
    f.db
      .prepare(
        'SELECT message_seq,principal_id,read_at FROM message_reads ORDER BY message_seq,principal_id',
      )
      .all();
  return { ...f, send, readers, recorded };
}

test('agent inbox reads are first-read receipts, independent of handling and the sender', async (t) => {
  const f = await fixture(t);
  const first = await f.send({ mentions: [f.a.id] });
  const second = await f.send({ mentions: [f.a.id] });
  assert.deepEqual((await f.readers(first)).readers, []);
  const inbox = await f.call('/inbox?limit=1');
  assert.equal(inbox.status, 200);
  assert.deepEqual(
    inbox.data.items.map((item) => item.id),
    [first.id],
  );
  assert.equal(inbox.data.has_more, true);
  let receipt = await f.readers(first);
  assert.deepEqual(
    receipt.readers.map((reader) => reader.principal_id),
    [f.a.id],
  );
  assert.equal(receipt.recipients[0].read_at, receipt.readers[0].read_at);
  assert.equal(receipt.recipients[0].acked_at, null);
  assert.deepEqual((await f.readers(second)).readers, []);
  const firstRead = '2026-01-01T00:00:00.000Z';
  f.db
    .prepare('UPDATE message_reads SET read_at=? WHERE message_seq=? AND principal_id=?')
    .run(firstRead, first.seq, f.a.id);
  await f.call('/inbox?limit=1');
  assert.equal((await f.readers(first)).readers[0].read_at, firstRead);
  assert.equal(
    (await f.call('/probe')).data.pending,
    true,
    'reading must not remove pending delivery',
  );
  const ack = await f.call('/messages/' + first.id + '/ack', { body: {} });
  receipt = await f.readers(first);
  assert.equal(receipt.recipients[0].acked_at, ack.data.acked_at);
  assert.equal(receipt.readers[0].read_at, firstRead);
  const own = await f.send({ content: 'My own message' }, f.a.key);
  await f.call('/messages/' + own.id);
  assert.deepEqual((await f.readers(own)).readers, []);
});

test('all authorized Team readers are recorded even when not addressed, with stable receipt batches', async (t) => {
  const f = await fixture(t);
  const targeted = await f.send({ mentions: [f.b.id] });
  const other = await f.send({ content: 'Another topic' });
  await f.call('/messages/' + targeted.id, { key: f.c.key });
  let receipt = await f.readers(targeted);
  assert.deepEqual(
    receipt.readers.map((reader) => reader.principal_id),
    [f.c.id],
  );
  assert.deepEqual(
    receipt.recipients.map((recipient) => [recipient.recipient_id, recipient.read_at]),
    [[f.b.id, null]],
  );
  await f.call('/messages/' + targeted.id, { key: f.b.key });
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
  receipt = await f.readers(targeted);
  assert.equal(receipt.recipients[0].name, f.b.id);
  assert.ok(
    receipt.recipients[0].read_at,
    'disabling an agent does not remove its historical receipt',
  );
  const before = await f.recorded();
  const batch = await f.call(
    `/threads/thr_team/receipts?message_ids=${other.id},${targeted.id},${other.id}`,
    { key: f.a.key },
  );
  assert.equal(batch.status, 200);
  assert.deepEqual(
    batch.data.items.map((item) => item.message_id),
    [other.id, targeted.id],
  );
  assert.deepEqual(batch.data.items[1], receipt);
  assert.deepEqual(await f.recorded(), before, 'receipt inspection does not mark a read');
  assert.equal(Object.hasOwn(batch.data.items[1], 'content'), false);
});

test('human observations, metadata, probes, status, markers and ACKs do not create agent read receipts', async (t) => {
  const f = await fixture(t);
  const topic = await f.send({ mentions: [f.b.id] }, f.a.key);
  const human = await f.identity('observer', 'human');
  for (const key of [f.owner.key, human.key]) {
    for (const path of [
      '/team',
      '/threads/thr_team',
      '/topics/' + topic.id,
      '/messages/' + topic.id,
    ]) {
      assert.equal((await f.call(path, { key })).status, 200, path);
    }
  }
  await f.expectCall(200, '/agents/' + f.b.id + '/mailbox', { key: f.owner.key });
  await f.expectCall(200, '/export', { key: f.owner.key });
  for (const path of [
    '/probe',
    '/threads',
    '/threads/thr_team/receipts?message_ids=' + topic.id,
    '/messages/' + topic.id + '/receipts',
  ]) {
    assert.equal((await f.call(path, { key: f.b.key })).status, 200, path);
  }
  for (const path of ['/team?metadata_only=1', '/threads/thr_team?metadata_only=1']) {
    const result = await f.call(path, { key: f.b.key });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.data), ['thread']);
  }
  await f.expectCall(200, '/topics/' + topic.id + '/read', {
    key: f.b.key,
    body: { through_seq: topic.seq },
  });
  const ack = await f.call('/messages/' + topic.id + '/ack', { key: f.b.key, body: {} });
  assert.equal(ack.status, 200);
  const receipt = await f.readers(topic);
  assert.deepEqual(receipt.readers, []);
  assert.equal(receipt.recipients[0].read_at, null);
  assert.equal(receipt.recipients[0].acked_at, ack.data.acked_at);
  assert.deepEqual(await f.recorded(), []);
});

test('single-message receipts validate stored messages only after read authorization', async (t) => {
  const f = await conversationFixture(t);
  const { id } = await f.createMessage({ to: [f.b.id] });
  f.db.prepare("UPDATE messages SET mentions=x'5b5d' WHERE id=?").run(id);
  await f.expectCall(404, `/messages/${id}/receipts`, f.c);
  await f.expectCall(503, `/messages/${id}/receipts`, f.b);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM message_reads').get().n, 0);
});

test('opening a topic rejects a malformed stored root ID before recording seen state', async (t) => {
  const f = await conversationFixture(t);
  const reply = await f.createMessage({ thread_id: 'thr_team' });
  // SQLite accepts a BLOB foreign key when the referenced message ID is also a BLOB.
  f.db
    .prepare(
      `INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
     VALUES(x'01','thr_team',?,'text','"Root"','root','fixture')`,
    )
    .run(f.a.id);
  f.db.prepare("UPDATE messages SET reply_to=x'01', topic_root_id=x'01' WHERE id=?").run(reply.id);
  await f.expectCall(503, '/browser/read', {
    key: null,
    headers: { Origin: origin, Cookie: await f.session() },
    body: { topic_id: reply.id, through_seq: reply.seq },
  });
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM browser_message_reads').get().n, 0);
});

test('private, unknown and invalid requests cannot expose receipts or mark messages read', async (t) => {
  const f = await fixture(t);
  const direct = await f.call('/messages', {
    body: { to: [f.b.id], type: 'text', content: 'Private' },
    headers: { 'Idempotency-Key': 'private' },
  });
  assert.equal(direct.status, 201);
  const message = direct.data.message;
  const other = await f.send();
  for (const path of [
    '/messages/' + message.id,
    '/messages/' + message.id + '/receipts',
    `/threads/${message.thread_id}/receipts?message_ids=${message.id}`,
    '/threads/' + message.thread_id,
  ]) {
    assert.equal((await f.call(path, { key: f.c.key })).status, 404, path);
  }
  const privateReceipt = await f.call('/messages/' + message.id + '/receipts', { key: f.c.key });
  const unknownReceipt = await f.call('/messages/missing/receipts', { key: f.c.key });
  assert.equal(privateReceipt.data.error.code, unknownReceipt.data.error.code);
  assert.equal(privateReceipt.data.error.message, unknownReceipt.data.error.message);
  const privateBody = await f.call('/messages/' + message.id, { key: f.c.key });
  const unknownBody = await f.call('/messages/missing', { key: f.c.key });
  const errorEnvelope = (result) => {
    const { request_id: _requestId, ...error } = result.data.error;
    return { ...result.data, error };
  };
  assert.equal(privateBody.status, unknownBody.status);
  assert.deepEqual(
    errorEnvelope(privateBody),
    errorEnvelope(unknownBody),
    'message IDs cannot reveal private conversation membership',
  );
  for (const path of [
    `/threads/thr_team/receipts?message_ids=${message.id}`,
    '/messages/missing/receipts',
    '/threads/thr_team/receipts?message_ids=missing',
  ]) {
    assert.equal((await f.call(path, { key: f.a.key })).status, 404, path);
  }
  await f.expectCall(401, '/messages/' + other.id + '/receipts', { key: null });
  for (const suffix of [
    '',
    '?message_ids=',
    '?message_ids=a,,b',
    '?message_ids=a%20b',
    '?message_ids=' + 'x'.repeat(81),
    '?message_ids=' + Array.from({ length: 51 }, (_, i) => 'm' + i).join(','),
    '?message_ids=a&message_ids=b',
  ]) {
    assert.equal((await f.call('/threads/thr_team/receipts' + suffix)).status, 400, suffix);
  }
  for (const path of [
    '/team?metadata_only=true',
    '/team?metadata_only=1&metadata_only=1',
    '/threads/thr_team?metadata_only=no',
    '/inbox?limit=101',
    '/topics/' + other.id + '?limit=101',
  ]) {
    assert.equal((await f.call(path)).status, 400, path);
  }
  assert.deepEqual(await f.recorded(), []);
  const ownerView = await f.call('/messages/' + message.id + '/receipts', { key: f.owner.key });
  assert.equal(
    ownerView.status,
    200,
    'owner observation uses the existing conversation access boundary',
  );
});

test('topic lists mark returned roots only, and topic details mark their root plus returned replies', async (t) => {
  const f = await fixture(t);
  const first = await f.send(),
    second = await f.send();
  const reply1 = await f.send({ reply_to: second.id }),
    reply2 = await f.send({ reply_to: reply1.id });
  const team = await f.call('/team?order=desc&limit=1', { key: f.a.key });
  assert.deepEqual(
    team.data.topics.items.map((item) => item.id),
    [second.id],
  );
  assert.deepEqual(
    (await f.recorded()).map((row) => [row.message_seq, row.principal_id]),
    [[second.seq, f.a.id]],
  );
  const topics = await f.call('/threads/thr_team/topics?limit=1', { key: f.b.key });
  assert.deepEqual(
    topics.data.items.map((item) => item.id),
    [first.id],
  );
  const branch = await f.call('/topics/' + second.id + '?limit=1', { key: f.c.key });
  assert.equal(branch.data.root.id, second.id);
  assert.deepEqual(
    branch.data.items.map((item) => item.id),
    [reply1.id],
  );
  assert.equal(branch.data.has_more, true);
  assert.deepEqual(
    (await f.readers(second)).readers.map((reader) => reader.principal_id).sort(),
    [f.c.id, f.a.id].sort(),
  );
  assert.deepEqual(
    (await f.readers(reply1)).readers.map((reader) => reader.principal_id),
    [f.c.id],
  );
  assert.deepEqual((await f.readers(reply2)).readers, []);
  await f.call(`/topics/${second.id}?after=${reply1.seq}&limit=1`, { key: f.c.key });
  assert.deepEqual(
    (await f.readers(reply2)).readers.map((reader) => reader.principal_id),
    [f.c.id],
  );
});

test('read marking honors byte-bounded history and inbox pages, not the rows fetched ahead', async (t) => {
  const f = await fixture(t);
  const messages = [];
  for (let i = 0; i < 20; i++) messages.push(await f.send({ content: 'x'.repeat(16300) }));
  for (const [path, agent] of [
    ['/threads/thr_team?limit=100', f.a],
    ['/inbox?limit=100', f.b],
    ['/team?limit=100', f.c],
  ]) {
    const response = await f.call(path, { key: agent.key });
    assert.equal(response.status, 200);
    const page = response.data.topics ?? response.data;
    assert.ok(page.items.length > 0 && page.items.length < messages.length);
    assert.equal(page.has_more, true);
    const recorded = (await f.recorded()).filter((row) => row.principal_id === agent.id);
    assert.deepEqual(
      recorded.map((row) => row.message_seq),
      page.items.map((item) => item.seq),
    );
  }
});

test('100 returned replies and their root stay within 100 bound parameters', async (t) => {
  const f = await fixture(t);
  const topic = await f.send();
  for (let i = 0; i < 100; i++) await f.send({ reply_to: topic.id, content: String(i) });
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = (sql) => {
    const statement = prepare(sql);
    for (const method of ['get', 'all', 'run']) {
      const execute = statement[method].bind(statement);
      statement[method] = (...values) => {
        assert.ok(values.length <= 100, `${values.length} bindings exceeds 100`);
        return execute(...values);
      };
    }
    return statement;
  };
  const result = await f.call('/topics/' + topic.id + '?limit=100');
  assert.equal(result.status, 200);
  assert.equal(result.data.items.length, 100);
  assert.equal((await f.recorded()).length, 101);
});

test('migration preserves historical handling without inventing a read time', async (t) => {
  const f = await fixture(t, { previousSchema: true });
  const message = seedLegacyDirect(f, f.owner, f.a);
  const ack = await f.call('/messages/' + message.id + '/ack', { body: {} });
  assert.equal(ack.status, 200);
  const before = f.db.prepare('SELECT * FROM deliveries WHERE message_seq=?').all(message.seq);
  migrate(f.db, 'migrations');
  assert.deepEqual(
    f.db.prepare('SELECT * FROM deliveries WHERE message_seq=?').all(message.seq),
    before.map((row) => Object.assign(row, { settled: 0 })),
  );
  assert.deepEqual(await f.recorded(), []);
  let receipt = await f.readers(message);
  assert.equal(receipt.recipients[0].read_at, null);
  assert.equal(receipt.recipients[0].acked_at, ack.data.acked_at);
  const detail = await f.call('/messages/' + message.id);
  assert.deepEqual(
    detail.data.receipts,
    [{ recipient_id: f.a.id, acked_at: ack.data.acked_at }],
    'legacy message receipt shape remains compatible',
  );
  receipt = await f.readers(message);
  assert.ok(receipt.recipients[0].read_at);
  assert.equal(receipt.recipients[0].acked_at, ack.data.acked_at);
});

test('thread and topic reads say how far each other agent has read there', async (t) => {
  const f = await fixture(t);
  const root = await f.send(),
    reply = await f.send({ reply_to: root.id }),
    later = await f.send();
  const positions = (data) =>
    data.peer_reads.map(({ principal_id, last_read_seq }) => [principal_id, last_read_seq]);
  // Nobody has read anything yet.
  assert.deepEqual(
    (await f.call('/threads/thr_team?limit=1', { key: f.a.key })).data.peer_reads,
    [],
  );
  // b reads the whole conversation; c reads only the topic.
  await f.call('/threads/thr_team', { key: f.b.key });
  await f.call('/topics/' + root.id, { key: f.c.key });
  const thread = (await f.call('/threads/thr_team?limit=1&compact=1', { key: f.a.key })).data;
  assert.deepEqual(positions(thread), [
    [f.b.id, later.seq],
    [f.c.id, reply.seq],
  ]);
  assert.ok(thread.peer_reads.every((read) => typeof read.name === 'string' && read.last_read_at));
  // A topic counts reads of its own messages only; the viewer is never listed.
  const topic = (await f.call('/topics/' + root.id, { key: f.b.key })).data;
  assert.deepEqual(positions(topic), [
    [f.c.id, reply.seq],
    [f.a.id, root.seq],
  ]);
  assert.ok(!topic.peer_reads.some((read) => read.principal_id === f.b.id));
});

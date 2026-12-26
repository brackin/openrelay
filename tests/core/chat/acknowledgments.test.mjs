import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

async function deliver(f, recipient = f.b) {
  const sent = await f.send({ to: [recipient.id] });
  assert.equal(sent.status, 201);
  return sent.data.message;
}

test('a failed 50-message ACK rolls the whole batch back and can be retried', async (t) => {
  const f = await conversationFixture(t);
  const messages = [];
  for (let i = 0; i < 50; i++) messages.push(await deliver(f));
  const ids = messages.map((m) => m.id);
  const ack = () => f.call('/inbox/ack', { key: f.b.key, body: { message_ids: ids } });
  const handled = () =>
    f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n;
  f.db.exec(`
    CREATE TEMP TRIGGER reject_ack BEFORE UPDATE OF acked_at ON deliveries
    WHEN OLD.message_seq=${messages[24].seq}
    BEGIN SELECT RAISE(ABORT,'fixture failure'); END;
  `);
  assert.equal((await ack()).status, 503);
  assert.equal(f.db.isTransaction, false);
  assert.equal(handled(), 0);
  f.db.exec('DROP TRIGGER reject_ack');
  const retried = await ack();
  assert.equal(retried.status, 200);
  assert.deepEqual(
    retried.data.acked.map((m) => m.message_id),
    ids,
  );
  assert.deepEqual(retried.data.not_delivered, []);
  assert.equal(handled(), 50);
  assert.deepEqual((await ack()).data, retried.data);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('batch ACK checks the receiver fence and preserves the first timestamp and input order', async (t) => {
  const f = await conversationFixture(t);
  const first = await deliver(f),
    second = await deliver(f),
    other = await deliver(f, f.c);
  const stamp = '2025-01-02T03:04:05.000Z';
  f.db.prepare('UPDATE deliveries SET acked_at=? WHERE message_seq=?').run(stamp, first.seq);
  f.db
    .prepare('INSERT INTO receiver_leases(principal_id,holder,fence,expires_at) VALUES (?,?,?,?)')
    .run(f.b.id, 'holder', 'current', Date.now() + 60000);
  const ack = (fence, message_ids, header = 'X-OpenRelay-Receiver') =>
    f.call('/inbox/ack', {
      key: f.b.key,
      headers: { [header]: fence },
      body: { message_ids },
    });
  const ids = [second.id, other.id, second.id, 'msg_unknown', first.id, other.id, 'msg_unknown'];
  const stale = await ack('stale', ids);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'receiver_lease_lost');
  const retired = await ack('current', ids, 'X-AgentPeerChat-Receiver');
  assert.equal(retired.status, 409, 'a retired receiver cannot silently bypass the lease');
  assert.equal(retired.data.error.code, 'receiver_lease_lost');
  const delivery = f.db.prepare('SELECT acked_at FROM deliveries WHERE message_seq=?');
  assert.equal(delivery.get(second.seq).acked_at, null);
  const batch = await ack('current', ids);
  assert.equal(batch.status, 200);
  const nextStamp = delivery.get(second.seq).acked_at;
  assert.ok(Number.isFinite(Date.parse(nextStamp)));
  assert.deepEqual(batch.data, {
    acked: [
      { message_id: second.id, acked_at: nextStamp },
      { message_id: first.id, acked_at: stamp },
    ],
    not_delivered: [other.id, 'msg_unknown'],
  });
  assert.equal(delivery.get(other.seq).acked_at, null);
  assert.deepEqual((await ack('current', [first.id, first.id])).data, {
    acked: [batch.data.acked[1]],
    not_delivered: [],
  });
});

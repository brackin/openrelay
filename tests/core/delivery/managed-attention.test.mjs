import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate } from '../../../server/sqlite.mjs';
import { conversationFixture, seedLegacyDirect } from '../../helpers/conversation-api.mjs';
import { capturePlans } from '../../helpers/query-plans.mjs';

const managed = { 'X-OpenRelay-Managed': '1' };
const scoped = (attempt) => ({ 'X-OpenRelay-Turn': attempt });

async function inbox(f, headers = managed) {
  const { status, data } = await f.call('/inbox?attention_only=1&limit=2', { headers });
  assert.equal(status, 200);
  return data.items.map((item) => item.id);
}

async function act(f, input, attempt, action = 'claim') {
  const { status, data } = await f.call('/receiver/claim', {
    body: { action, attempt, messages: [{ message_id: input.id, revision: 0 }] },
  });
  assert.equal(status, 200);
  return data.items[0].state;
}

async function ack(f, input, headers) {
  const { status, data } = await f.call('/messages/' + input.id + '/ack', { headers, body: {} });
  assert.equal(status, 200);
  return data.new_attention;
}

test('upgrading skips 4,000 pending reservations in managed scans and ACK hints', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0078' });
  const { db, owner, a } = f;
  const first = seedLegacyDirect(f, owner, a);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4003)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    SELECT 'm'||i,?,?, 'text',json_quote('hello'),i,'fixture' FROM n`).run(
    first.thread_id,
    owner.id,
  );
  db.prepare(`INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at)
    SELECT ?,seq,id<>'m4001',CASE WHEN id='m4002' THEN created_at END
    FROM messages WHERE seq>?`).run(a.id, first.seq);
  db.prepare(`INSERT INTO delivery_turns(recipient_id,message_seq,attempt,revision,conversation,human_seq)
    SELECT ?,seq,'prior_'||seq,0,id,seq FROM messages WHERE seq>? ORDER BY seq LIMIT 4000`).run(
    a.id,
    first.seq,
  );
  migrate(db, 'migrations');

  const attempt = crypto.randomUUID();
  assert.equal(await act(f, first, attempt), 'claimed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM unclaimed_attention').get().n, 1);
  const plans = capturePlans(db, (sql) => sql.includes('unclaimed_attention'));
  assert.deepEqual(await inbox(f), ['m4003']);
  assert.equal(await ack(f, first, scoped(attempt)), true);
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.match(plan, /SEARCH a USING PRIMARY KEY \(recipient_id=\? AND message_seq>\?\)/);
    assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/);
  }
  await ack(f, { id: 'm4003' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM unclaimed_attention').get().n, 0);
  // A stray candidate cannot bypass the actual reservation.
  db.prepare('INSERT INTO unclaimed_attention VALUES(?,?)').run(a.id, first.seq + 1);
  assert.deepEqual(await inbox(f), []);
  assert.equal(await ack(f, first, scoped(attempt)), undefined);
  assert.deepEqual(await inbox(f, {}), ['m1', 'm2']);
});

test('release, rollback and recovery preserve managed, scoped and raw attention', async (t) => {
  const f = await conversationFixture(t);
  const input = await f.createMessage({ to: [f.a.id] }, f.owner);
  const worker = crypto.randomUUID(),
    other = crypto.randomUUID();
  assert.deepEqual(await inbox(f), [input.id]);
  assert.equal(await act(f, input, worker), 'claimed');
  assert.deepEqual(await inbox(f), []);
  assert.deepEqual(await inbox(f, {}), [input.id]);
  f.db.exec('BEGIN');
  assert.equal(await act(f, input, worker, 'release'), 'released');
  assert.deepEqual(await inbox(f), [input.id]);
  f.db.exec('ROLLBACK');
  assert.deepEqual(await inbox(f), []);
  assert.deepEqual(await inbox(f, scoped(worker)), [input.id]);
  assert.equal(await act(f, input, worker, 'resume'), 'claimed');
  assert.equal(await act(f, input, worker, 'release'), 'released');
  assert.deepEqual(await inbox(f), [input.id]);
  assert.equal(await act(f, input, other), 'claimed');
  assert.deepEqual(await inbox(f), []);
  await ack(f, input, scoped(other));
  assert.deepEqual(await inbox(f, {}), []);
  f.db.exec('DELETE FROM delivery_turns');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM unclaimed_attention').get().n, 0);
});

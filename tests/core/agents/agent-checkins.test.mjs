// Check-in timestamps stay visible without invalidating unrelated workspace summaries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';
import { expectStatus } from '../../helpers/http.mjs';

const { peerReads } = await importSource(
  "export { peerReads } from './src/messages/read-receipts.ts';",
);

test('check-in inserts, coalesced checks and updates reuse the same peer summary', async (t) => {
  const { db, call, expectCall, send, a, b, owner } = await conversationFixture(t);
  const sent = await send({ thread_id: 'thr_team' }, b);
  assert.equal(sent.status, 201);
  const { message } = sent.data;
  const peers = () => peerReads(db, owner.id, message.thread_id);
  const initial = peers();
  assert.deepEqual(initial, []);
  const changes = db.prepare('SELECT total_changes() AS n');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const start = new Date().toISOString();
  for (const [advance, writes] of [
    [0, 1],
    [29000, 0],
    [2000, 1],
  ]) {
    t.mock.timers.tick(advance);
    for (const path of ['/probe?attention_only=1', '/coordination']) {
      const before = changes.get().n;
      await expectCall(200, path, a);
      assert.equal(changes.get().n - before, writes, path);
      assert.strictEqual(peers(), initial, path);
    }
    const status = (await call('/agents/receiving', owner)).data.items.find((p) => p.id === a.id);
    const expected = writes ? new Date().toISOString() : start;
    assert.equal(status.last_checked_at, expected);
    assert.equal(status.last_context_at, expected);
    assert.equal(status.pending_count, 1);
  }

  // This request writes both diagnostics and a real first-read receipt.
  t.mock.timers.tick(31000);
  await expectCall(200, '/inbox?include_context=1', a);
  const read = peers();
  assert.deepEqual(
    read.map((p) => p.principal_id),
    [a.id],
  );
  const receipt = async () =>
    (await call('/messages/' + message.id + '/receipts', owner)).data.recipients.find(
      (p) => p.recipient_id === a.id,
    );
  assert.equal((await receipt()).acked_at, null);
  await expectCall(200, '/messages/' + message.id + '/ack', { key: a.key, body: {} });
  assert.notStrictEqual(peers(), read, 'an ACK invalidates summary reuse');
  const handled = await receipt();
  assert.ok(handled.acked_at);
  assert.equal(handled.read_at, read[0].last_read_at);

  // Losing observability storage must not prevent the agent from reading its inbox.
  db.exec('DROP TABLE agent_receiving_activity');
  const warnings = t.mock.method(console, 'warn', () => {});
  await expectCall(200, '/inbox', a);
  assert.match(warnings.mock.calls[0].arguments[0], /receiving_activity_unavailable/);
});

for (const [path, table] of [
  ['/probe', 'agent_receiving_activity'],
  ['/coordination', 'agent_context_activity'],
]) {
  test(path + ' trigger writes invalidate owner unread and notification summaries', async (t) => {
    const { db, call, expectCall, send, session } = await conversationFixture(t);
    const browser = { key: null, headers: { Cookie: await session() } };
    await expectStatus(201, send({ thread_id: 'thr_team' }));
    db.exec(`CREATE TRIGGER mark_seen AFTER INSERT ON ${table} BEGIN
      INSERT INTO browser_message_reads(message_seq,principal_id) SELECT seq,'owner' FROM messages;
    END`);
    const counts = async () => {
      const unread = await call('/browser/unread', browser);
      const badge = await call('/browser/notifications?limit=1', browser);
      return [unread.data.conversations.length, badge.data.unread_count];
    };
    assert.deepEqual(await counts(), [1, 1]);
    await expectCall(200, path);
    assert.deepEqual(await counts(), [0, 0]);
  });
}

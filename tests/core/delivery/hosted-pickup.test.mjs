import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpCall } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

// Capture the real inbox.ready POST after the fixture's verification challenge.
// The host knows its agent ID from setup and only gets a hint in the callback.
async function hosted(t, pending = 1) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { f, wake, events } = await wakeFixture(t);
  freezeSqlite(f.db);
  const post = t.mock.method(events, 'fetcher');
  const send = () => f.createMessage({ to: [f.a.id], content: 'Ready?' }, f.owner);
  let latest;
  try {
    for (let i = 0; i < pending; i++) latest = await send();
    t.mock.timers.tick(1);
    await events.runOnce();
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
  assert.equal(post.mock.callCount(), 1);
  const event = JSON.parse(post.mock.calls[0].arguments[1].body);
  assert.equal(event.name, 'inbox.ready');
  assert.equal(event.data.pending_count, pending);
  assert.equal(event.data.latest_message_id, latest.id);
  const args = {
    wake_for: f.a.id,
    attempt: crypto.randomUUID(),
    messages: [{ message_id: event.data.latest_message_id, revision: 0 }],
  };
  const tool = async (name, input) => {
    const result = await mcpCall(f, f.a.key, name, input);
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const pickup = (overrides = {}) => tool('claim_delivery', { ...args, ...overrides });
  return { f, send, latest, args, tool, pickup };
}

function checkEffects(f, expected = []) {
  for (const table of ['message_reads', 'delivery_turns']) {
    const rows = f.db.prepare('SELECT message_seq FROM ' + table + ' ORDER BY message_seq').all();
    assert.deepEqual(
      rows.map((row) => row.message_seq),
      expected,
      table,
    );
  }
  for (const table of ['receiver_leases', 'browser_message_reads'])
    assert.equal(f.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0, table);
}

function changed(result, id) {
  assert.deepEqual(result.items, [{ message_id: id, state: 'changed' }]);
  assert.equal(result.wake, undefined);
}

test('one inbox.ready hint takes two MCP calls to answer and leaves a new input unread', async (t) => {
  const { f, latest, args, pickup, send, tool } = await hosted(t);
  checkEffects(f);
  const { items, wake } = await pickup();
  assert.deepEqual(items, [{ message_id: latest.id, state: 'claimed' }]);
  assert.equal(wake.agent.id, f.a.id);
  assert.equal(wake.agent.name, f.a.id);
  assert.equal(wake.message.id, latest.id);
  assert.equal(wake.message.content, 'Ready?');
  assert.ok(wake.coordination.instructions);
  checkEffects(f, [latest.seq]);
  const receipt = f.db.prepare(
    'SELECT acked_at FROM deliveries WHERE message_seq=? AND recipient_id=?',
  );
  assert.equal(receipt.get(latest.seq, f.a.id).acked_at, null);
  const next = await send();
  const reply = await tool('send_message', {
    attempt: args.attempt,
    reply_to: wake.message.id,
    notify: 'reply',
    acknowledge_input: wake.message.id,
    content: 'Yes.',
    idempotency_key: 'answer-' + wake.message.id,
  });
  assert.equal(reply.acknowledged_input, latest.id);
  assert.equal(reply.new_attention, true);
  assert.ok(receipt.get(latest.seq, f.a.id).acked_at);
  assert.equal(receipt.get(next.seq, f.a.id).acked_at, null);
  checkEffects(f, [latest.seq]);
});

test('simultaneous pickups deliver one body and replay never resumes the winner', async (t) => {
  const { f, latest, pickup } = await hosted(t);
  const attempts = [crypto.randomUUID(), crypto.randomUUID()];
  const results = await Promise.all(attempts.map((attempt) => pickup({ attempt })));
  const won = results.findIndex((result) => result.items[0].state === 'claimed');
  assert.notEqual(won, -1);
  assert.equal(results[won].wake.message.id, latest.id);
  changed(results[1 - won], latest.id);
  changed(await pickup({ attempt: attempts[won] }), latest.id);
  checkEffects(f, [latest.seq]);
});

test('a stale or foreign hint cannot substitute the only eligible delivery', async (t) => {
  const { f, latest, pickup } = await hosted(t);
  const other = await f.createMessage({ to: [f.b.id] }, f.owner);
  changed(await pickup({ messages: [{ message_id: other.id, revision: 0 }] }), other.id);
  checkEffects(f);
  await f.expectCall(200, '/messages/' + latest.id, {
    method: 'PATCH',
    key: f.owner.key,
    body: { content: 'Changed since the callback' },
  });
  changed(await pickup(), latest.id);
  checkEffects(f);
});

test('multiple pending messages require a scan even if the hint names the latest', async (t) => {
  const { f, latest, pickup } = await hosted(t, 2);
  changed(await pickup(), latest.id);
  checkEffects(f);
});

test('a second arrival invalidates an otherwise correct single-message hint', async (t) => {
  const { f, latest, pickup, send } = await hosted(t);
  await send();
  changed(await pickup(), latest.id);
  checkEffects(f);
});

test('hosted pickup requires the connected agent and one fresh revision-zero claim', async (t) => {
  const { f, args, latest } = await hosted(t);
  for (const invalid of [
    { wake_for: f.b.id },
    { action: 'resume' },
    { messages: [{ message_id: latest.id, revision: 1 }] },
    { messages: [...args.messages, { message_id: 'msg_another', revision: 0 }] },
  ]) {
    const result = await mcpCall(f, f.a.key, 'claim_delivery', { ...args, ...invalid });
    assert.equal(result.isError, true, JSON.stringify(invalid));
    checkEffects(f);
  }
});

test('a hosted wake rechecks its credential and receiver fence before exposing the message', async (t) => {
  const { f, args } = await hosted(t);
  const stale = await f.call('/receiver/claim', {
    body: args,
    headers: { 'X-OpenRelay-Receiver': 'retired' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'receiver_lease_lost');
  checkEffects(f);
  const revoked = await f.callDuringBody('/receiver/claim', { body: args }, () => {
    f.db
      .prepare('UPDATE tokens SET revoked_at=? WHERE principal_id=?')
      .run(new Date().toISOString(), f.a.id);
  });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.data.error.code, 'unauthorized');
  checkEffects(f);
});

test('a hosted claim cannot read a conversation after membership is removed', async (t) => {
  const { f, args, latest } = await hosted(t);
  const result = await f.callDuringBody('/receiver/claim', { body: args }, () => {
    f.db
      .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
      .run(latest.thread_id, f.a.id);
  });
  assert.equal(result.status, 200);
  changed(result.data, latest.id);
  checkEffects(f);
});

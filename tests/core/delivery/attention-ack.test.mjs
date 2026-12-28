import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';
import { cliApi } from '../../helpers/cli-api.mjs';

async function fixture(t) {
  const f = await conversationFixture(t);
  const send = () => f.createMessage({ to: [f.a.id] }, f.owner);
  const tool = async (name, args) => {
    const result = await mcpCall(f, f.a.key, name, args);
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const claim = async (...inputs) => {
    const attempt = crypto.randomUUID();
    const { items } = await tool('claim_delivery', {
      attempt,
      messages: inputs.map(({ id }) => ({ message_id: id, revision: 0 })),
    });
    assert.deepEqual(
      items.map(({ state }) => state),
      inputs.map(() => 'claimed'),
    );
    return attempt;
  };
  return { ...f, send, tool, claim };
}

test('a follow-up arriving during a hosted MCP turn is hinted without reading or claiming it', async (t) => {
  const f = await fixture(t);
  const first = await f.send();
  const start = () => f.tool('start', { attention_only: true, managed: true });
  const { inbox } = await start();
  assert.equal(inbox.has_more, false);
  assert.deepEqual(
    inbox.items.map((item) => item.id),
    [first.id],
  );
  const attempt = await f.claim(first);
  const followup = await f.send();
  await f.tool('send_message', {
    attempt,
    reply_to: first.id,
    notify: 'reply',
    content: 'First answer',
    idempotency_key: 'answer-first',
  });
  const ack = () => f.tool('acknowledge_message', { attempt, message_id: first.id });
  const receipt = await ack();
  assert.equal(receipt.new_attention, true);
  assert.equal(receipt.message_id, first.id);
  const { data } = await f.call('/messages/' + followup.id + '/receipts', f.owner);
  assert.deepEqual(data.readers, []);
  assert.equal(data.recipients[0].acked_at, null);
  assert.deepEqual(
    (await start()).inbox.items.map((item) => item.id),
    [followup.id],
  );
  await f.claim(followup);
  assert.deepEqual(await ack(), { message_id: first.id, acked_at: receipt.acked_at });
});

test('only newer unclaimed attention for this agent triggers the hint on a claimed batch ACK', async (t) => {
  const f = await fixture(t);
  const first = await f.send();
  await f.send(); // An unresolved older delivery is not a new arrival.
  const last = await f.send();
  const attempt = await f.claim(first, last);
  const quiet = await f.send();
  f.db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.seq);
  await f.claim(await f.send());
  await f.createMessage({ to: [f.b.id] }, f.owner);
  const body = { message_ids: [last.id, first.id, last.id] };
  const headers = { 'X-OpenRelay-Turn': attempt };
  const batch = await f.call('/inbox/ack', { body, headers });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.new_attention, undefined);
  assert.deepEqual(
    batch.data.acked.map((item) => item.message_id),
    [last.id, first.id],
  );
  await f.send();
  const replay = await f.tool('acknowledge_message', { ...body, attempt });
  assert.deepEqual(replay, { ...batch.data, new_attention: true });
  const single = await f.call('/messages/' + first.id + '/ack', { headers, body: {} });
  assert.deepEqual(single.data, { ...batch.data.acked[1], new_attention: true });
  const manual = await f.call('/inbox/ack', { body });
  assert.deepEqual(manual.data, batch.data);
  await f.expectCall(409, '/inbox/ack', {
    body,
    headers: { 'X-OpenRelay-Turn': crypto.randomUUID() },
  });
});

test('CLI ack preserves the turn hint and a fresh managed start collects the next message', async (t) => {
  const f = await cliApi(t);
  const to = [f.agents[0].principal.id];
  const first = await f.send(1, { to });
  const turn = crypto.randomUUID();
  await f.success(0, ['claim', first.id, turn]);
  const second = await f.send(1, { to });
  const receipt = await f.success(0, ['ack', first.id], { turn });
  assert.equal(receipt.new_attention, true);
  const { inbox } = await f.success(0, ['start', '--attention-only', '--managed']);
  assert.deepEqual(
    inbox.items.map((item) => item.id),
    [second.id],
  );
});

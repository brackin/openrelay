import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { mcpCall } from '../../helpers/conversation-api.mjs';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import { freezeSqlite } from '../replay/simultaneous.mjs';

// Real MCP tools and durable callback queue, with only the clock and outbound
// HTTP replaced. A host may stop immediately after its reply is committed.
async function hosted(t, run) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const { f, calls, wake, events } = await wakeFixture(t);
  freezeSqlite(f.db);
  f.env.RECEIVER_WAIT = {
    notify(principal) {
      assert.equal(f.db.isTransaction, false);
      events.onSettlement(principal);
    },
  };
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  const send = () => f.createMessage({ to: [f.a.id] }, f.owner);
  const tool = async (name, args) => {
    const result = await mcpCall(f, f.a.key, name, args);
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const receipt = async ({ id }) => {
    const { data } = await f.call('/messages/' + id + '/receipts', f.owner);
    return data.recipients.find((row) => row.recipient_id === f.a.id);
  };
  try {
    events.start();
    const first = await send();
    await tick(1);
    const accepted = Date.now();
    assert.deepEqual(calls.events, [accepted]);
    const start = async () =>
      (await tool('start', { attention_only: true, managed: true })).inbox.items;
    const inputs = await start();
    assert.deepEqual(
      inputs.map((row) => row.id),
      [first.id],
    );
    const attempt = crypto.randomUUID();
    const claim = await tool('claim_delivery', {
      attempt,
      messages: [{ message_id: first.id, revision: inputs[0].revision ?? 0 }],
    });
    assert.equal(claim.items[0].state, 'claimed');
    const reply = (options = {}) =>
      tool('send_message', {
        attempt,
        reply_to: first.id,
        notify: 'reply',
        content: 'Status',
        idempotency_key: 'one-reply',
        ...options,
      });
    await run({
      first,
      attempt,
      send,
      start,
      tool,
      reply,
      receipt,
      tick,
      accepted,
      calls: calls.events,
    });
  } finally {
    await Promise.all([wake.close(), events.close()]);
  }
}

test('a linked MCP progress reply leaves handling and the follow-up wake pending', (t) =>
  hosted(t, async ({ first, attempt, send, tool, reply, receipt, tick, accepted, calls }) => {
    await tick(3000);
    const progress = await reply();
    assert.equal(progress.acknowledged_input, undefined);
    await tick(1000);
    await send();
    await tick(1);
    assert.equal((await receipt(first)).acked_at, null);
    assert.deepEqual(calls, [accepted]);
    await tool('acknowledge_message', { attempt, message_id: first.id });
    await tick(1);
    assert.deepEqual(calls, [accepted, Date.now()]);
  }));

test('an explicit final MCP reply permits the next wake at the original cooldown', (t) =>
  hosted(t, async ({ first, send, reply, receipt, tick, accepted, calls }) => {
    const final = await reply({ acknowledge_input: first.id });
    assert.equal(final.acknowledged_input, first.id);
    assert.equal(final.new_attention, undefined);
    assert.ok((await receipt(first)).acked_at);
    const next = await send();
    await tick(1999);
    assert.deepEqual(calls, [accepted]);
    await tick(1);
    assert.deepEqual(calls, [accepted, accepted + 2000]);
    assert.equal((await receipt(next)).acked_at, null);
  }));

test('a final MCP reply hints at a queued follow-up and releases its wake without reading it', (t) =>
  hosted(t, async ({ first, send, start, reply, receipt, tick, accepted, calls }) => {
    await tick(3000);
    const next = await send();
    await tick(1);
    assert.deepEqual(calls, [accepted]);
    const final = await reply({ acknowledge_input: first.id });
    assert.equal(final.acknowledged_input, first.id);
    assert.equal(final.new_attention, true);
    await tick(1);
    assert.deepEqual(calls, [accepted, Date.now()]);
    const pending = await receipt(next);
    assert.equal(pending.read_at, null);
    assert.equal(pending.acked_at, null);
    assert.deepEqual(
      (await start()).map((row) => row.id),
      [next.id],
      'the next worker can still claim the input',
    );
    await tick(45000);
    assert.equal(calls.length, 2, 'one callback for each input');
  }));

for (const complete of [false, true]) {
  test('a host exits after its last send, explicit completion=' + complete, (t) =>
    hosted(t, async ({ first, send, reply, tick, accepted, calls, receipt }) => {
      await tick(3000);
      await reply(complete ? { acknowledge_input: first.id } : {});
      // No more requests from this worker. The next human message arrives
      // four seconds after the previous callback was accepted.
      await tick(1000);
      const next = await send();
      await tick(1);
      const immediate = [accepted, accepted + 4001];
      assert.deepEqual(calls, complete ? immediate : [accepted]);
      await tick(40999);
      assert.deepEqual(calls, complete ? immediate : [accepted, accepted + 45000]);
      assert.equal((await receipt(next)).acked_at, null);
    }),
  );
}

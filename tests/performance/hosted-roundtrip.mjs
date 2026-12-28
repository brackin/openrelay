// Hosted-style delivery with an immediately available, scripted MCP caller.
// Keep real timers and SQLite. Advance only the application clock between
// trials, so every owner post arrives after the normal two-second cooldown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeFixture } from '../helpers/wake-deadlines.mjs';
import { mcpCall } from '../helpers/conversation-api.mjs';
import { freezeSqlite } from '../core/replay/simultaneous.mjs';
import { medianMs } from './timing.mjs';

test('local hosted callback through a linked MCP answer', { timeout: 30000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f, events, wake, calls } = await wakeFixture(t);
  const { db, a, owner } = f;
  const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
  freezeSqlite(db);
  f.env.RECEIVER_WAIT = {
    notify(id) {
      events.onSettlement(id);
    },
  };
  let callback;
  const accept = events.fetcher;
  events.fetcher = async (...args) => {
    const response = await accept(...args);
    callback.resolve(performance.now());
    return response;
  };
  const call = async (name, args) => {
    const result = await mcpCall(f, a.key, name, args);
    assert.ok(!result.isError);
    return result.structuredContent;
  };
  const samples = [];
  events.start();
  try {
    for (let i = 0; i < 24; i++) {
      t.mock.timers.tick(3000);
      callback = Promise.withResolvers();
      const before = performance.now();
      const input = await f.createMessage({ to: [a.id], content: 'Ready?' }, owner);
      const accepted = await callback.promise;
      const { inbox } = await call('start', {
        attention_only: true,
        managed: true,
        include_peers: false,
        known_version: 1,
      });
      assert.deepEqual(
        inbox.items.map((row) => row.id),
        [input.id],
      );
      const attempt = crypto.randomUUID();
      const { items } = await call('claim_delivery', {
        attempt,
        messages: [{ message_id: input.id, revision: inbox.items[0].revision ?? 0 }],
      });
      assert.equal(items[0].state, 'claimed');
      const claimed = performance.now();
      const result = await call('send_message', {
        attempt,
        reply_to: input.id,
        notify: 'reply',
        acknowledge_input: input.id,
        content: 'Ready.',
        idempotency_key: 'answer-' + i,
      });
      const saved = performance.now();
      assert.equal(result.acknowledged_input, input.id);
      assert.equal(result.message.reply_to, input.id);
      assert.equal(calls.events.length, i + 1);
      assert.equal(
        db
          .prepare('SELECT COUNT(*) AS n FROM messages WHERE reply_to=? AND sender_id=?')
          .get(input.id, a.id).n,
        1,
      );
      if (i >= 3)
        samples.push({
          callback: accepted - before,
          claim: claimed - accepted,
          answer: saved - claimed,
          total: saved - before,
        });
    }
  } finally {
    await Promise.all([events.close(), wake.close()]);
  }
  const medians = Object.fromEntries(
    Object.keys(samples[0]).map((k) => [k, medianMs(samples.map((row) => row[k]))]),
  );
  t.diagnostic(
    JSON.stringify({ node: process.version, sqlite, trials: samples.length, median_ms: medians }),
  );
});

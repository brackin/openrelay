// Hosted-style delivery with an immediately available, scripted MCP caller.
// Keep real timers and SQLite. Advance only the application clock between
// trials, so every owner post arrives after the normal two-second cooldown.
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { wakeFixture } from '../helpers/wake-deadlines.mjs';
import { mcpCall } from '../helpers/conversation-api.mjs';
import { freezeSqlite } from '../core/replay/simultaneous.mjs';
import { medianMs } from './timing.mjs';

for (const rtt of [0, 80]) {
  test(
    'local callback through a linked MCP answer, tool RTT ' + rtt + ' ms',
    { timeout: 60000 },
    async (t) => {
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
        callback.resolve({ accepted: performance.now(), data: JSON.parse(args[1].body).data });
        return response;
      };
      let toolCount = 0;
      const call = async (name, args) => {
        toolCount++;
        if (rtt) await delay(rtt / 2);
        const result = await mcpCall(f, a.key, name, args);
        if (rtt) await delay(rtt / 2);
        assert.ok(!result.isError);
        return result.structuredContent;
      };
      const samples = { separate: [], combined: [] };
      events.start();
      try {
        for (let i = 0; i < 48; i++) {
          const combined = i % 4 === 1 || i % 4 === 2;
          toolCount = 0;
          t.mock.timers.tick(3000);
          callback = Promise.withResolvers();
          const before = performance.now();
          const input = await f.createMessage({ to: [a.id], content: 'Ready?' }, owner);
          const { accepted, data } = await callback.promise;
          assert.equal(data.pending_count, 1);
          assert.equal(data.latest_message_id, input.id);
          if (!combined) {
            const { inbox, coordination } = await call('start', {
              attention_only: true,
              managed: true,
              include_peers: false,
            });
            assert.ok(coordination.instructions);
            assert.deepEqual(
              inbox.items.map((row) => row.id),
              [input.id],
            );
          }
          const attempt = crypto.randomUUID();
          const { items, wake: context } = await call('claim_delivery', {
            attempt,
            messages: [{ message_id: data.latest_message_id, revision: 0 }],
            ...(combined ? { wake_for: a.id } : {}),
          });
          assert.equal(items[0].state, 'claimed');
          if (combined) {
            assert.equal(context.agent.id, a.id);
            assert.equal(context.message.id, input.id);
            assert.ok(context.coordination.instructions);
          }
          const claimed = performance.now();
          const result = await call('send_message', {
            attempt,
            reply_to: input.id,
            notify: 'reply',
            ...(combined ? { acknowledge_input: input.id } : {}),
            content: 'Ready.',
            idempotency_key: 'answer-' + i,
          });
          const answered = performance.now();
          if (combined) assert.equal(result.acknowledged_input, input.id);
          else {
            const ack = await call('acknowledge_message', { attempt, message_id: input.id });
            assert.equal(ack.message_id, input.id);
            assert.ok(ack.acked_at);
          }
          const finished = performance.now();
          assert.equal(toolCount, combined ? 2 : 4);
          assert.equal(result.message.reply_to, input.id);
          assert.equal(calls.events.length, i + 1);
          assert.equal(
            db
              .prepare('SELECT COUNT(*) AS n FROM messages WHERE reply_to=? AND sender_id=?')
              .get(input.id, a.id).n,
            1,
          );
          if (i >= 6)
            samples[combined ? 'combined' : 'separate'].push({
              callback: accepted - before,
              claim: claimed - accepted,
              reply_response: answered - before,
              total: finished - before,
            });
        }
      } finally {
        await Promise.all([events.close(), wake.close()]);
      }
      for (const [mode, series] of Object.entries(samples)) {
        const medians = Object.fromEntries(
          Object.keys(series[0]).map((k) => [k, medianMs(series.map((row) => row[k]))]),
        );
        t.diagnostic(
          JSON.stringify({
            node: process.version,
            sqlite,
            simulated_rtt_ms: rtt,
            mode,
            trials: series.length,
            median_ms: medians,
          }),
        );
      }
    },
  );
}

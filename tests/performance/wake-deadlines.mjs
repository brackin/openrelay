// Uses actual API sends, SQLite triggers and wall-clock timers.
// Each phase has a fresh in-memory DB. Both transports stop at an in-process callback.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';

import { wakeFixture } from '../helpers/wake-deadlines.mjs';

async function measure({ f, calls, wake, events }, phase) {
  wake.start();
  events.start();
  try {
    await wait(phase);
    const sent = Date.now();
    const result = await f.send({ thread_id: 'thr_team' }, { key: f.owner.key });
    assert.equal(result.status, 201);
    const due = (table) =>
      f.db.prepare('SELECT next_attempt_at AS at FROM ' + table + " WHERE state='queued'").get().at;
    const deadlines = { native: due('native_wake_queue'), events: due('mcp_event_queue') };
    while (!calls.native.length || !calls.events.length) {
      assert.ok(Date.now() - sent < 10000, 'callback missing');
      await wait(20);
    }
    const sample = {};
    assert.ok(deadlines.native >= sent - 1 && deadlines.events >= sent - 1);
    for (const key of ['native', 'events']) {
      assert.equal(calls[key].length, 1);
      assert.ok(calls[key][0] >= deadlines[key], 'callbacks must respect coalescing');
      sample[key] = calls[key][0] - sent;
      sample[key + 'Overdue'] = calls[key][0] - deadlines[key];
    }
    return sample;
  } finally {
    await Promise.all([events.close(), wake.close()]);
  }
}

test('time from Team send to each wake transport', async (t) => {
  const cases = [];
  for (let phase = 50; phase < 2000; phase += 100) cases.push([await wakeFixture(t), phase]);
  const samples = await Promise.all(cases.map(([f, phase]) => measure(f, phase)));
  for (const key of Object.keys(samples[0])) {
    const ms = samples.map((r) => r[key]).sort((a, b) => a - b);
    t.diagnostic(
      JSON.stringify({
        key,
        ms,
        p50: (ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2,
        p95: ms[Math.ceil(ms.length * 0.95) - 1],
      }),
    );
  }
});

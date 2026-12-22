import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { conversationFixture } from '../helpers/conversation-api.mjs';
import { NativeWakeDispatcher } from '../../server/wake-dispatcher.mjs';
test('Native outbox overlap', async (t) => {
  const f = await conversationFixture(t);
  const marks = {},
    duplicates = [];
  let active = 0,
    peak = 0;
  const wake = (f.env.NATIVE_WAKE = new NativeWakeDispatcher(f.db, {
    fetcher: async (_url, { body }) => {
      const { principal_id: id } = JSON.parse(body);
      if (marks[id]) duplicates.push(id);
      marks[id] = Date.now();
      peak = Math.max(++active, peak);
      await wait(id === f.b.id ? 4000 : 20);
      active--;
      return new Response(null, { status: 200 });
    },
  }));
  const agents = [
    f.b,
    f.a,
    f.c,
    await f.identity('four'),
    await f.identity('five'),
    await f.identity('six'),
    await f.identity('seven'),
  ];
  for (const a of agents)
    await wake.configure(a.id, {
      provider: 'grokbot',
      url: 'https://api2.cursor.sh/automations/webhook/benchmark-fixture',
      token: 'fixture-only',
    });
  f.db.exec('UPDATE native_wake_queue SET next_attempt_at=0');
  await wake.runOnce();
  wake.start();
  const post = async (targets) => {
    const result = await f.send(
      { thread_id: 'thr_team', mentions: targets.map((t) => t.id) },
      { key: f.owner.key },
    );
    assert.equal(result.status, 201);
  };
  try {
    await post([f.b]);
    const deadline = Date.now() + 10000;
    while (!marks[f.b.id]) {
      assert.ok(Date.now() < deadline, 'first callback missing');
      await wait(10);
    }
    const start = Date.now();
    await post(agents.slice(1));
    while (Object.keys(marks).length < agents.length) {
      if (Date.now() - start > 14000) throw Error('timed out');
      await wait(20);
    }
    const times = agents
      .slice(1)
      .map((a) => marks[a.id] - start)
      .sort((a, b) => a - b);
    assert.ok(peak <= 4);
    t.diagnostic(JSON.stringify({ otherWaitsMs: times, peak }));
  } finally {
    await wake.close();
  }
  assert.deepEqual(duplicates, []);
});

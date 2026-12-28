// Measure when the native server finishes a broadcast response and the waiting pickups.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryFixture } from '../helpers/native-server.mjs';
import { medianMs } from './timing.mjs';

test('one committed post with several waiting receivers', async (t) => {
  const { app, call, owner } = await deliveryFixture(t, { autoStart: false });
  const db = app.database;
  const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
  const agents = [];
  for (let i = 0; i < 31; i++) {
    const { principal, token } = await call('/agents', owner.access_key, { name: 'Fixture ' + i });
    agents.push({ id: principal.id, token: token.token, holder: crypto.randomUUID() });
  }
  const hub = app.agentEvents;
  const notify = hub.notify.bind(hub),
    wait = hub.wait.bind(hub);
  let commit, sent, ready, receivers;
  const pickups = [];
  t.mock.method(hub, 'notify', (ids) => {
    commit = performance.now();
    return notify(ids);
  });
  t.mock.method(hub, 'wait', (...args) => {
    const result = wait(...args);
    if (hub.waiting === receivers) ready.resolve();
    return result;
  });
  app.server.on('request', (req, res) => {
    res.once('finish', () => {
      if (req.url.endsWith('/messages')) sent = performance.now();
      if (req.url.endsWith('/receiver/next')) pickups.push(performance.now());
    });
  });
  for (const count of [1, 8, 31]) {
    receivers = count;
    const current = agents.slice(0, count);
    const sender = [],
      first = [],
      last = [];
    for (let i = -1; i < 5; i++) {
      ready = Promise.withResolvers();
      const held = current.map(({ token, holder }) =>
        call('/receiver/next', token, {
          holder,
          attempt: crypto.randomUUID(),
          wait_ms: 20000,
        }),
      );
      await Promise.race([ready.promise, ...held]);
      assert.equal(hub.waiting, count);
      pickups.length = 0;
      const { message } = await call(
        '/messages',
        owner.access_key,
        {
          thread_id: 'thr_team',
          type: 'text',
          content: 'Question',
          mentions: current.map((a) => a.id),
        },
        { send: true },
      );
      const results = await Promise.all(held);
      for (const row of results) {
        assert.equal(row.state, 'claimed');
        assert.equal(row.message.id, message.id);
      }
      assert.equal(pickups.length, count);
      if (i >= 0) {
        sender.push(sent - commit);
        first.push(pickups[0] - commit);
        last.push(pickups.at(-1) - commit);
      }
      // Settle only this round, outside the measured interval.
      assert.equal(
        db
          .prepare(`UPDATE deliveries SET acked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE message_seq=? AND acked_at IS NULL`)
          .run(message.seq).changes,
        count,
      );
    }
    t.diagnostic(
      JSON.stringify({
        node: process.version,
        sqlite,
        count,
        sender_ms: medianMs(sender),
        first_ms: medianMs(first),
        last_ms: medianMs(last),
      }),
    );
  }
});

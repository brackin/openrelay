import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';

function queuedKeys(keys) {
  const due = new Set(keys);
  let polls = 0;
  return {
    due,
    polls: () => polls,
    prepare(sql) {
      // This fixture has no saved native callbacks to recover on startup.
      if (sql.includes('FROM native_wake_targets')) return { all: () => [] };
      return {
        get: () => undefined,
        run: () => ({ changes: 0 }),
        all() {
          polls++;
          return [...due].map((id) => ({
            principal_id: id,
            subscription_id: id,
            next_attempt_at: 0,
          }));
        },
      };
    },
  };
}

for (const Dispatcher of [McpEventsService, NativeWakeDispatcher]) {
  test(`${Dispatcher.name} fills available slots for queued keys without waiting for a timer`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const db = queuedKeys(['a', 'b', 'c', 'd', 'e', 'f']);
    const dispatcher = new Dispatcher(db);
    const held = new Map([...db.due].map((id) => [id, Promise.withResolvers()]));
    const calls = [];
    dispatcher.dispatch = async (id) => {
      calls.push(id);
      db.due.delete(id);
      await held.get(id).promise;
    };
    dispatcher.start();
    const running = dispatcher.runOnce();
    try {
      await settle();
      assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
      held.get('a').resolve();
      await settle();
      await settle();
      assert.deepEqual(calls, ['a', 'b', 'c', 'd', 'e']);
      held.get('b').resolve();
      await settle();
      await settle();
      assert.deepEqual(calls, ['a', 'b', 'c', 'd', 'e', 'f']);
      assert.equal(db.polls(), 3, 'one additional poll per newly available slot');
    } finally {
      for (const job of held.values()) job.resolve();
      await dispatcher.close();
      await running;
    }
    await settle();
    assert.equal(db.polls(), 3, 'no poll after shutdown');
  });

  test(`${Dispatcher.name} waits for a normal poll after a storage failure`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const dispatcher = new Dispatcher(queuedKeys(['a', 'b', 'c', 'd', 'e']));
    let attempts = 0;
    dispatcher.dispatch = async () => {
      attempts++;
      throw new Error('Storage failure');
    };
    dispatcher.start();
    try {
      await assert.rejects(dispatcher.runOnce(), /Storage failure/);
      await settle();
      await settle();
      assert.equal(attempts, 4);
    } finally {
      await dispatcher.close();
    }
  });

  test(`${Dispatcher.name} keeps all callback work tracked after another dispatch fails`, async () => {
    const db = queuedKeys(['failed', 'pending']);
    const dispatcher = new Dispatcher(db);
    let release,
      finished = false,
      closed = false;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const calls = [];
    dispatcher.dispatch = async (id) => {
      calls.push(id);
      if (id === 'failed') {
        db.due.delete(id);
        throw new Error('Fixture storage failure');
      }
      await pending;
    };
    const running = dispatcher.runOnce();
    const result = running.then(
      () => {
        finished = true;
      },
      (error) => {
        finished = true;
        return error;
      },
    );
    await settle();
    assert.equal(
      finished,
      false,
      'A failed peer must not make an active callback disappear from run tracking',
    );
    // The next tick still sees the pending key. It must wait for the original
    // callback, even though the failed key has already freed its slot.
    let polled = false;
    const next = dispatcher.runOnce().then(() => {
      polled = true;
    });
    await settle();
    assert.equal(polled, false, 'The second poll lost track of an active callback');
    assert.deepEqual(calls, ['failed', 'pending'], 'No callback is dispatched twice');
    const closing = dispatcher.close().then(() => {
      closed = true;
    });
    await settle();
    assert.equal(
      closed,
      false,
      'Shutdown must await the remaining callback before closing its database',
    );
    release();
    assert.match((await result).message, /Fixture storage failure/);
    await Promise.all([next, closing]);
    assert.equal(polled, true);
    assert.deepEqual(calls, ['failed', 'pending']);
    await dispatcher.runOnce();
    assert.equal(calls.length, 2);
  });
}

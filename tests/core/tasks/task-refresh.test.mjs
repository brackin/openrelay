import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshTaskGroups } from '../../../web/tasks/task-refresh.js';

for (const first of [404, 503]) {
  test('Task refresh retries only transient errors when ' + first + ' arrives first', async () => {
    const pending = new Map();
    const outcomes = new Map();
    const calls = [];
    const groups = new Map([
      ['gone', ['a']],
      ['busy', ['b', 'c']],
      ['ready', ['d']],
    ]);
    const run = refreshTaskGroups(groups, {
      current: () => true,
      api: async (path) => {
        calls.push(path);
        if (path === '/tasks/ready') return { task: { title: 'Ready' } };
        const { promise, reject } = Promise.withResolvers();
        pending.set(path === '/tasks/gone' ? 404 : 503, reject);
        return promise;
      },
      paint: (card, result) => outcomes.set(card, result),
    });
    for (const status of [first, first === 404 ? 503 : 404]) {
      pending.get(status)(Object.assign(new Error('Unavailable'), { status }));
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await run, false);
    assert.deepEqual(calls, ['/tasks/gone', '/tasks/busy', '/tasks/ready']);
    assert.deepEqual(outcomes.get('a'), { task: null, unavailable: true, retry: false });
    for (const id of ['b', 'c'])
      assert.deepEqual(outcomes.get(id), { task: null, unavailable: true, retry: true });
    assert.deepEqual(outcomes.get('d'), {
      task: { title: 'Ready' },
      unavailable: false,
      retry: false,
    });
  });
}

test('An identity change drops outstanding task reads and stops before the next batch', async () => {
  let current = true,
    calls = 0;
  const groups = new Map(Array.from({ length: 6 }, (_, index) => [String(index), [index]]));
  const run = refreshTaskGroups(groups, {
    api: async () => {
      calls++;
      return { task: { title: 'Private' } };
    },
    current: () => current,
    paint: () => assert.fail('painted old identity'),
  });
  current = false;
  assert.equal(await run, false);
  assert.equal(calls, 4);
});

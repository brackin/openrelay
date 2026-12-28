import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshTaskGroups } from '../../../web/tasks/task-refresh.js';
import { onSignedOut } from '../../../web/shared/api-client.js';

const ready = { id: 'ready', title: 'Ready', revision: 1, status: 'open' };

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
        if (path === '/tasks/ready') return { task: ready };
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
      task: ready,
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

test('a late task card rejection cannot sign out the next session', async () => {
  let current = true;
  const signOuts = [];
  onSignedOut((error) => signOuts.push(error));
  const error = Object.assign(new Error('Expired'), { status: 401 });
  const refresh = () =>
    refreshTaskGroups(new Map([['ready', ['card']]]), {
      api: async () => {
        throw error;
      },
      current: () => current,
      paint: () => {},
    });
  const stale = refresh();
  current = false;
  await stale;
  assert.deepEqual(signOuts, []);
  current = true;
  await refresh();
  assert.deepEqual(signOuts, [error]);
});

test('an incomplete or mismatched task card stays retryable', async () => {
  for (const task of [undefined, { ...ready, id: 'other' }, { ...ready, revision: 0 }]) {
    const results = [];
    const complete = await refreshTaskGroups(new Map([['ready', ['card']]]), {
      api: async () => ({ task }),
      current: () => true,
      paint: (_card, result) => results.push(result),
    });
    assert.equal(complete, false);
    assert.deepEqual(results, [{ task: null, unavailable: true, retry: true }]);
  }
});

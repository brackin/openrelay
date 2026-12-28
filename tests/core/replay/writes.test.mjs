import assert from 'node:assert/strict';
import { test } from 'node:test';
import { worker } from '../../helpers/worker.mjs';
import { freezeSqlite, simultaneous } from './simultaneous.mjs';

import { cases as chat } from './chat.mjs';
import { cases as delivery } from './delivery.mjs';
import { cases as identities } from './identities.mjs';
import { cases as oauth } from './oauth.mjs';
import { cases as rpc } from './rpc.mjs';
import { cases as tasks } from './tasks.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';

const cases = [chat, delivery, identities, oauth, rpc, tasks].flatMap(Object.entries);

test('every registered write has exactly one replay scenario', async () => {
  const { operations, rootRoutes } = await importSource(`
    export { operations } from './src/registry.ts';
    export { rootRoutes } from './src/index.ts';
  `);
  const expected = [...operations, ...rootRoutes.filter((route) => 'match' in route)]
    .filter((op) => op.method !== 'GET')
    .map((op) => op.method + ' ' + op.path);
  const covered = cases.map(([label]) => label).filter((label) => !label.startsWith('GET '));
  assert.deepEqual(covered.sort(), expected.sort());
});

// Observe the real request pair, not setup calls or the case name alone.
for (const [label, exercise] of cases)
  test(label, async (t) => {
    const [method, template] = label.split(' ');
    const route = new RegExp('^' + template.replaceAll('{id}', '[^/]+') + '$');
    const fetch = worker.fetch;
    const twice = simultaneous(t);
    const requests = [];
    let matched = false;
    t.mock.method(worker, 'fetch', (request, env, ctx) => {
      freezeSqlite(env.DB);
      const path = new URL(request.url).pathname.replace(/^\/api\/v1/, '');
      if (request.method === method && route.test(path)) requests.push([request.url, Date.now()]);
      return fetch(request, env, ctx);
    });
    await exercise(t, async (call) => {
      const start = requests.length;
      const pair = await twice(call);
      const [a, b] = requests.slice(start);
      if (a && b && a[0] === b[0] && a[1] === b[1]) matched = true;
      return pair;
    });
    assert.ok(matched, 'Expected a same-millisecond pair through ' + label);
  });

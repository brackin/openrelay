// Files that ship on their own cannot import the shared tables, so they keep copies: the routed
// Hermes runner, owner initialization and the deployment smoke test spell the API paths they
// call, and the Hermes runner keeps the read-tool list its native hook also keeps. Each copy
// must still match its source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { migrate, openDatabase } from '../server/sqlite.mjs';
import { ROUTES } from '../scripts/client-routes.mjs';
import { initializeOwner } from '../scripts/owner-init.mjs';
import { runSmoke } from '../deploy/google/smoke-test.mjs';
import { READ_TOOLS, OPENRELAY_ROUTES } from '../deploy/hermes/run-hermes.mjs';

const bundle = await build({
  stdin: {
    contents:
      "export { default as worker } from './src/index.ts'; export { operations } from './src/registry.ts';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const { worker, operations } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);

/** Whether a registry operation serves this method and path (under /api/v1). */
function served(method, path) {
  const escape = (text) => text.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  return operations.some(
    (op) =>
      op.method === method &&
      new RegExp(
        '^' +
          op.path
            .split(/\{\w+\}/)
            .map(escape)
            .join('[^/]+') +
          '$',
      ).test(path),
  );
}

test('the routed Hermes runner calls each Relay route with the client route table method and path', () => {
  assert.ok(Object.keys(OPENRELAY_ROUTES).length > 0);
  for (const [name, target] of Object.entries(OPENRELAY_ROUTES))
    assert.deepEqual(target, ROUTES[name], `OPENRELAY_ROUTES.${name} differs from ROUTES.${name}`);
});

test('owner initialization and the deployment smoke test call only routes the registry serves', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db, 'migrations');
  const env = {
    DB: db,
    SETUP_SECRET: 'standalone-copies-setup-secret-32-bytes',
    ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) },
  };
  /** @type {[string, string][]} */
  const requests = [];
  // In process: no deployment is contacted and no port is opened.
  const fetchImpl = async (url, init = {}) => {
    const request = new Request(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    requests.push([request.method, new URL(request.url).pathname]);
    return worker.fetch(request, env);
  };
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-standalone-copies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = { url: 'https://openrelay.example.test', setupSecret: env.SETUP_SECRET, directory };
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    // Creating the owner, then reusing its saved access.
    assert.equal((await initializeOwner(owner)).reused, false);
    assert.equal((await initializeOwner(owner)).reused, true);
  } finally {
    globalThis.fetch = realFetch;
  }
  const access = JSON.parse(await readFile(join(directory, 'owner-access.json'), 'utf8'));
  const report = await runSmoke(access, { fetchImpl });
  assert.equal(report.ok, true, report.error);
  assert.equal(report.cleanup.ok, true);

  // A missing list is not proof that the ACK removed a message from the inbox.
  let justAcknowledged = false;
  const incomplete = await runSmoke(access, {
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (justAcknowledged && path.endsWith('/inbox')) return Response.json({});
      const response = await fetchImpl(url, init);
      justAcknowledged = path.endsWith('/ack') && response.ok;
      return response;
    },
  });
  assert.equal(incomplete.ok, false);
  assert.match(incomplete.error, /confirm removal from the pending inbox/);
  assert.equal(incomplete.cleanup.ok, true);

  const called = new Set(requests.map(([method, pathname]) => method + ' ' + pathname));
  assert.ok(called.size >= 10, [...called].join('\n'));
  for (const call of called) {
    const [method, pathname] = call.split(' ');
    assert.match(pathname, /^\/api\/v1\//);
    assert.ok(
      served(method, pathname.slice('/api/v1'.length)),
      `${call} is not a registry operation`,
    );
  }
});

test('the Hermes runner and its native hook treat the same tools as reads', async () => {
  const plugin = await readFile(
    new URL('../deploy/hermes/routing_plugin.py', import.meta.url),
    'utf8',
  );
  const declaration = /^SAFE_READS = frozenset\(\{([^}]*)\}\)$/m.exec(plugin);
  assert.ok(declaration, 'routing_plugin.py declares SAFE_READS');
  const safeReads = [...(declaration?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(safeReads.toSorted(), [...READ_TOOLS].toSorted());
});

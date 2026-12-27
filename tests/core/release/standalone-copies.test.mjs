// The owner setup and VM smoke test ship without the shared route table.
// Check the paths they call against the API registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';
import { initializeOwner } from '../../../scripts/owner-init.mjs';
import { runSmoke } from '../../../deploy/google/smoke-test.mjs';

const { worker, operations } = await importSource(`
  export { default as worker } from './src/index.ts';
  export { operations } from './src/registry.ts';
`);

/** Whether a registry operation serves this method and path (under /api/v1). */
function served(method, path) {
  return operations.some((op) => op.method === method && op.match(path) !== null);
}

async function deployment(t) {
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
  const directory = await tempDirectory(t, 'openrelay-standalone-copies-');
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
  return { access, fetchImpl, requests };
}

test('owner initialization and the deployment smoke test call only routes the registry serves', async (t) => {
  const { access, fetchImpl, requests } = await deployment(t);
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

test('cleanup requires the revoked keys of each disposable agent, even in a large workspace', async (t) => {
  const { access, fetchImpl } = await deployment(t);
  for (const hidden of [true, false]) {
    const checked = [];
    const result = await runSmoke(access, {
      fetchImpl: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        if (
          pathname.endsWith('/tokens') &&
          init.headers.Authorization === 'Bearer ' + access.access_key
        ) {
          const id = searchParams.get('principal_id');
          checked.push(id);
          // A busy workspace can have unrelated live keys on its entire first page.
          if (hidden || !id) return Response.json({ items: [], next_cursor: 'more' });
        }
        return fetchImpl(url, init);
      },
    });
    assert.equal(result.ok, !hidden);
    assert.equal(result.cleanup.ok, !hidden);
    assert.deepEqual(checked, result.cleanup.disabled_agent_ids);
    assert.equal(checked.length, 2);
  }
});

test('a mismatched creation response cannot add another agent to the cleanup set', async (t) => {
  const { access, fetchImpl } = await deployment(t);
  const unrelated = await fetchImpl(access.url + '/api/v1/agents', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + access.access_key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Existing fixture' }),
  }).then((response) => response.json());
  const result = await runSmoke(access, {
    fetchImpl: async (url, init) => {
      const response = await fetchImpl(url, init);
      if (!url.endsWith('/agents')) return response;
      const created = await response.json();
      return Response.json(
        { ...created, principal: { ...created.principal, id: unrelated.principal.id } },
        { status: 201 },
      );
    },
  });
  assert.equal(result.ok, false);
  const me = await fetchImpl(access.url + '/api/v1/me', {
    headers: { Authorization: 'Bearer ' + unrelated.token.token },
  });
  assert.equal(me.status, 200);
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.cleanup.disabled_agent_ids.length, 1);
  assert.ok(!result.cleanup.disabled_agent_ids.includes(unrelated.principal.id));
});

test('cleanup finds a creation committed before interruption without reusing the stopped signal', async (t) => {
  const { access, fetchImpl } = await deployment(t);
  const controller = new AbortController();
  let created;
  const report = await runSmoke(access, {
    signal: controller.signal,
    fetchImpl: async (url, init) => {
      init.signal.throwIfAborted();
      const response = await fetchImpl(url, init);
      if (!url.endsWith('/agents')) return response;
      const { principal } = await response.json();
      created = principal.id;
      controller.abort();
      throw new Error('dropped response');
    },
  });
  assert.equal(report.ok, false);
  assert.ok(created);
  assert.deepEqual(report.cleanup, { ok: true, disabled_agent_ids: [created], errors: [] });
  assert.doesNotMatch(JSON.stringify(report), /agt_[a-f0-9]{64}/);
});

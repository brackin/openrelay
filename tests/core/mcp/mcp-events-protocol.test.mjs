import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus, expectStatusFor, jsonRequest } from '../../helpers/http.mjs';
import { hash, worker } from '../../helpers/worker.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';

const origin = 'https://events.example.test';
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  t.after(() => db.close());
  for (const [id, kind] of [
    ['owner', 'owner'],
    ['a', 'agent'],
    ['b', 'agent'],
  ]) {
    db.prepare('INSERT INTO principals(id,name,kind) VALUES(?,?,?)').run(id, id, kind);
    db.prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES(?,?,?,'Fixture','access')",
    ).run('token-' + id, id, hash('key-' + id));
  }
  const calls = [];
  const events = {
    async list(context, params) {
      calls.push({ method: 'list', context, params });
      return {
        events: [
          {
            name: 'inbox.ready',
            description: 'Addressed inbox work',
            delivery: ['webhook'],
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            payloadSchema: { type: 'object' },
          },
        ],
      };
    },
    async subscribe(context, params) {
      calls.push({ method: 'subscribe', context, params });
      return {
        id: 'sub_fixture',
        refreshBefore: '2030-01-01T00:00:00Z',
        cursor: null,
        truncated: false,
      };
    },
    async unsubscribe(context, params) {
      calls.push({ method: 'unsubscribe', context, params });
      return {};
    },
    async status(principal) {
      return {
        supported: true,
        configured: true,
        active_subscriptions: 1,
        subscriptions: [{ id: 'sub_fixture', state: 'idle' }],
        automatic_wake: true,
        pending_count: 0,
        principal,
      };
    },
    async disconnect(principal, id) {
      calls.push({ method: 'disconnect', principal, id });
      return this.status(principal);
    },
    async retry(principal, id) {
      calls.push({ method: 'retry', principal, id });
      return this.status(principal);
    },
  };
  const env = {
    DB: db,
    MCP_EVENTS: events,
    SETUP_SECRET: 'fixture-setup-secret-at-least-32characters',
    ASSETS: { fetch: () => new Response('', { status: 404 }) },
  };
  async function rpc(method, params = {}, { modern = false, key = 'key-a' } = {}) {
    const response = await worker.fetch(
      new Request(origin + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(modern ? { 'MCP-Method': method, 'MCP-Protocol-Version': '2026-07-28' } : {}),
          ...(modern && method === 'tools/call' ? { 'MCP-Name': params.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: { ...params, ...(modern ? { _meta: meta } : {}) },
        }),
      }),
      env,
    );
    return { status: response.status, data: await response.json() };
  }
  function api(path, { method = 'GET', body, key = 'key-owner', cookie, site = origin } = {}) {
    return jsonRequest(worker, env, origin + '/api/v1' + path, {
      method,
      key,
      body,
      headers: cookie ? { Cookie: cookie, Origin: site } : {},
    });
  }
  return { db, env, events, calls, rpc, api, expectApi: expectStatusFor(api) };
}

for (const modern of [false, true])
  test(`MCP Events shares authenticated ${modern ? 'modern discovery' : 'legacy initialization'} and tools transport`, async (t) => {
    const f = await fixture(t);
    const discovery = await f.rpc(
      modern ? 'server/discover' : 'initialize',
      modern
        ? {}
        : {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'fixture', version: '1' },
          },
      { modern },
    );
    assert.equal(discovery.status, 200, JSON.stringify(discovery.data));
    assert.deepEqual(discovery.data.result.capabilities.events, {});
    const listed = await f.rpc('events/list', {}, { modern });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.result.events[0].name, 'inbox.ready');
    const params = {
      name: 'inbox.ready',
      arguments: {},
      delivery: {
        mode: 'webhook',
        url: 'https://receiver.example.test/event',
        secret: 'whsec_fixture',
      },
      ttlMs: 3600000,
    };
    const subscribed = await f.rpc('events/subscribe', params, { modern });
    assert.equal(subscribed.data.result.id, 'sub_fixture');
    assert.deepEqual(f.calls.at(-1), {
      method: 'subscribe',
      context: { principalId: 'a', tokenId: 'token-a', origin },
      params,
    });
    const stopped = await f.rpc(
      'events/unsubscribe',
      { ...params, delivery: { mode: 'webhook', url: params.delivery.url } },
      { modern },
    );
    assert.equal(stopped.status, 200);
    assert.ok(stopped.data.result);
    const tools = await f.rpc('tools/list', {}, { modern });
    assert.ok(tools.data.result.tools.some((tool) => tool.name === 'send_message'));
    assert.ok(tools.data.result.tools.some((tool) => tool.name === 'add_reaction'));
    assert.equal(tools.data.result.ttlMs, modern ? 60_000 : undefined);
    assert.equal(tools.data.result.cacheScope, modern ? 'private' : undefined);
    assert.equal(discovery.data.result.ttlMs, modern ? 0 : undefined);
    const context = { name: 'get_context', arguments: {} };
    for (const id of ['a', 'b']) {
      const { data } = await f.rpc('tools/call', context, { modern, key: 'key-' + id });
      assert.equal(data.result.structuredContent.me.id, id);
      assert.equal(data.result.ttlMs, undefined);
      assert.equal(data.result.cacheScope, undefined);
    }
    await expectStatus(401, f.rpc('tools/list', {}, { modern, key: 'invalid' }));
    await expectStatus(403, f.rpc('tools/call', context, { modern, key: 'key-owner' }));
    await expectStatus(403, f.rpc('events/list', {}, { modern, key: 'key-owner' }));
    await expectStatus(401, f.rpc('events/list', {}, { modern, key: 'invalid' }));
  });

test('event protocol errors are categorized without leaking callback credentials', async (t) => {
  const f = await fixture(t);
  f.events.subscribe = async () => {
    throw Object.assign(new Error('secret and callback should never appear'), {
      code: -32015,
      reason: 'challenge_failed',
    });
  };
  let response = await f.rpc('events/subscribe', {});
  assert.equal(response.data.error.code, -32015);
  assert.equal(response.data.error.data.reason, 'challenge_failed');
  assert.ok(!JSON.stringify(response.data).includes('secret and callback'));
  f.events.subscribe = async () => {
    throw new Error('private-url-token');
  };
  response = await f.rpc('events/subscribe', {});
  assert.equal(response.data.error.code, -32603);
  assert.ok(!JSON.stringify(response.data).includes('private-url-token'));
  f.env.MCP_EVENTS = undefined;
  const init = await f.rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture', version: '1' },
  });
  assert.equal(init.data.result.capabilities.events, undefined);
  assert.equal((await f.rpc('events/list')).data.error.code, -32601);
});

test('event settings and manual inbox requests require the owner and validate their scope', async (t) => {
  const f = await fixture(t);
  await f.expectApi(403, '/agents/a/event-wake', { key: 'key-a' });
  await f.expectApi(404, '/agents/missing/event-wake');
  assert.equal((await f.api('/agents/a/event-wake')).data.subscriptions.length, 1);
  await f.expectApi(200, '/agents/a/event-wake/retry', {
    method: 'POST',
    body: { subscription_id: 'sub_fixture' },
  });
  assert.deepEqual(f.calls.at(-1), { method: 'retry', principal: 'a', id: 'sub_fixture' });
  assert.equal(
    (await f.api('/agents/a/event-wake/retry', { method: 'POST', body: { principal_id: 'b' } }))
      .status,
    400,
  );
  await f.expectApi(405, '/agents/a/event-wake/retry');
  await f.expectApi(200, '/agents/a/event-wake', { method: 'DELETE', body: {} });
  assert.deepEqual(f.calls.at(-1), { method: 'disconnect', principal: 'a', id: undefined });
  f.db.prepare("UPDATE principals SET active=0 WHERE id='a'").run();
  await f.expectApi(400, '/agents/a/event-wake/retry', { method: 'POST', body: {} });
  await f.expectApi(200, '/agents/a/event-wake', { method: 'DELETE' });
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES('owner-session','owner',?,'Fixture','session')",
    )
    .run(hash('session-owner'));
  await f.expectApi(403, '/agents/a/event-wake', {
    method: 'DELETE',
    key: null,
    cookie: 'ag_session=session-owner',
    site: 'https://hostile.test',
  });
  f.env.MCP_EVENTS = undefined;
  assert.equal((await f.api('/agents/a/event-wake')).data.supported, false);
  await f.expectApi(501, '/agents/a/event-wake', { method: 'DELETE' });
});

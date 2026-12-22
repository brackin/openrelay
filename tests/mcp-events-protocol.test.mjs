import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { worker } from './helpers/worker.mjs';
import { migrate, openDatabase } from '../server/sqlite.mjs';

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
    ).run(
      'token-' + id,
      id,
      createHash('sha256')
        .update('key-' + id)
        .digest('hex'),
    );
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
  async function api(
    path,
    { method = 'GET', body, key = 'key-owner', cookie, site = origin } = {},
  ) {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(cookie ? { Cookie: cookie, Origin: site } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    return { status: response.status, data: await response.json() };
  }
  return { db, env, events, calls, rpc, api };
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
    assert.equal((await f.rpc('events/list', {}, { modern, key: 'key-owner' })).status, 403);
    assert.equal((await f.rpc('events/list', {}, { modern, key: 'invalid' })).status, 401);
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
  assert.equal((await f.api('/agents/a/event-wake', { key: 'key-a' })).status, 403);
  assert.equal((await f.api('/agents/missing/event-wake')).status, 404);
  assert.equal((await f.api('/agents/a/event-wake')).data.subscriptions.length, 1);
  assert.equal(
    (
      await f.api('/agents/a/event-wake/retry', {
        method: 'POST',
        body: { subscription_id: 'sub_fixture' },
      })
    ).status,
    200,
  );
  assert.deepEqual(f.calls.at(-1), { method: 'retry', principal: 'a', id: 'sub_fixture' });
  assert.equal(
    (await f.api('/agents/a/event-wake/retry', { method: 'POST', body: { principal_id: 'b' } }))
      .status,
    400,
  );
  assert.equal((await f.api('/agents/a/event-wake/retry')).status, 405);
  assert.equal((await f.api('/agents/a/event-wake', { method: 'DELETE', body: {} })).status, 200);
  assert.deepEqual(f.calls.at(-1), { method: 'disconnect', principal: 'a', id: undefined });
  f.db.prepare("UPDATE principals SET active=0 WHERE id='a'").run();
  assert.equal(
    (await f.api('/agents/a/event-wake/retry', { method: 'POST', body: {} })).status,
    400,
  );
  assert.equal((await f.api('/agents/a/event-wake', { method: 'DELETE' })).status, 200);
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES('owner-session','owner',?,'Fixture','session')",
    )
    .run(createHash('sha256').update('session-owner').digest('hex'));
  assert.equal(
    (
      await f.api('/agents/a/event-wake', {
        method: 'DELETE',
        key: null,
        cookie: 'ag_session=session-owner',
        site: 'https://hostile.test',
      })
    ).status,
    403,
  );
  f.env.MCP_EVENTS = undefined;
  assert.equal((await f.api('/agents/a/event-wake')).data.supported, false);
  assert.equal((await f.api('/agents/a/event-wake', { method: 'DELETE' })).status, 501);
});

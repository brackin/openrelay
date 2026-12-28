import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, origin, worker } from '../../helpers/conversation-api.mjs';
import { jsonRequest } from '../../helpers/http.mjs';

test('event protocol errors are categorized without leaking callback credentials', async (t) => {
  const f = await conversationFixture(t);
  const rpc = (method, params = {}) =>
    jsonRequest(worker, f.env, origin + '/mcp', {
      key: f.a.key,
      headers: { Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method, params },
    });
  const events = {};
  f.env.MCP_EVENTS = events;
  events.subscribe = async () => {
    throw Object.assign(new Error('secret and callback should never appear'), {
      code: -32015,
      reason: 'challenge_failed',
    });
  };
  let response = await rpc('events/subscribe');
  assert.equal(response.data.error.code, -32015);
  assert.equal(response.data.error.data.reason, 'challenge_failed');
  assert.ok(!JSON.stringify(response.data).includes('secret and callback'));
  events.subscribe = async () => {
    throw new Error('private-url-token');
  };
  response = await rpc('events/subscribe');
  assert.equal(response.data.error.code, -32603);
  assert.ok(!JSON.stringify(response.data).includes('private-url-token'));
  f.env.MCP_EVENTS = undefined;
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture', version: '1' },
  });
  assert.equal(init.data.result.capabilities.events, undefined);
  assert.equal((await rpc('events/list')).data.error.code, -32601);
});

test('event settings and manual inbox requests require the owner and validate their scope', async (t) => {
  const f = await conversationFixture(t);
  const path = '/agents/' + f.a.id + '/event-wake';
  const retry = path + '/retry';
  const deleteRequest = { ...f.owner, method: 'DELETE' };
  const disconnect = t.mock.fn(async () => ({ supported: true }));
  const schedule = t.mock.fn(async () => ({ supported: true }));
  f.env.MCP_EVENTS = { disconnect, retry: schedule };
  await f.expectCall(403, path);
  await f.expectCall(404, '/agents/missing/event-wake', f.owner);
  await f.expectCall(200, retry, { ...f.owner, body: { subscription_id: 'sub_fixture' } });
  assert.deepEqual(schedule.mock.calls.at(-1).arguments.slice(0, 2), [f.a.id, 'sub_fixture']);
  await f.expectCall(400, retry, { ...f.owner, body: { principal_id: f.b.id } });
  await f.expectCall(405, retry, f.owner);
  await f.expectCall(200, path, { ...deleteRequest, body: {} });
  assert.deepEqual(disconnect.mock.calls.at(-1).arguments.slice(0, 2), [f.a.id, undefined]);
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.a.id);
  await f.expectCall(400, retry, { ...f.owner, body: {} });
  await f.expectCall(200, path, deleteRequest);
  await f.expectCall(403, path, {
    method: 'DELETE',
    key: null,
    headers: { Cookie: await f.session(), Origin: 'https://hostile.test' },
  });
  f.env.MCP_EVENTS = undefined;
  assert.equal((await f.call(path, f.owner)).data.supported, false);
  await f.expectCall(501, path, deleteRequest);
});

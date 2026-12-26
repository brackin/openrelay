import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';
import { NativeWakeDispatcher } from '../../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../../server/mcp-events.mjs';
import { ROUTES } from '../../../scripts/shared/routes.mjs';

const spec = JSON.parse(
  await readFile(new URL('../../../public/openapi.json', import.meta.url), 'utf8'),
);
const {
  worker,
  routes,
  operations,
  checkClientRoutes,
  operation,
  reply,
  wideCursor,
  toolWideCursor,
  z,
} = await importSource(`
  export { default as worker } from './src/index.ts';
  export { routes, operations, checkClientRoutes } from './src/registry.ts';
  export { operation, reply, wideCursor, toolWideCursor } from './src/operations.ts';
  export { z } from 'zod/v4';
`);

test('the published OpenAPI document matches the registry', async () => {
  const { spec: generated } = await import('../../../scripts/build/openapi.mjs');
  assert.deepEqual(
    JSON.parse(JSON.stringify(generated)),
    spec,
    'Run npm run build:server to regenerate public/openapi.json.',
  );
});

test('each API method and path is unique and public endpoints precede authentication', () => {
  const seen = new Set();
  let requiresSignIn = false;
  for (const route of routes) {
    if (route.auth !== 'public') requiresSignIn = true;
    else assert.equal(requiresSignIn, false, String(route.path));
    if (!('match' in route)) continue;
    const key = route.method + ' ' + route.path;
    assert.ok(!seen.has(key), key);
    seen.add(key);
  }
  assert.equal(seen.size, operations.length);
});

test('each client route is served by exactly one registry operation of its name', () => {
  // The registry runs this check when it loads; a drifted table stops the server and this file.
  checkClientRoutes(ROUTES, operations);
  const drifted = (table, name) =>
    assert.throws(() => checkClientRoutes(table, operations), new RegExp(`route ${name}\\b`));
  const { read_me, read_message, check_inbox, ...others } = ROUTES;
  // A wrong path: one no operation serves, or another operation's, with or without an MCP tool.
  drifted({ ...ROUTES, read_me: { method: 'GET', path: '/myself' } }, 'read_me');
  drifted({ ...ROUTES, read_message: ROUTES.get_message_receipts }, 'read_message');
  drifted({ ...ROUTES, check_inbox: ROUTES.list_threads }, 'check_inbox');
  drifted({ ...ROUTES, read_me: { method: 'PATCH', path: '/me' } }, 'read_me');
  // A wrong name, for an operation without an MCP tool and for one with a tool.
  drifted({ ...others, read_message, check_inbox, whoami: read_me }, 'whoami');
  drifted({ ...others, read_me, check_inbox, get_message: read_message }, 'get_message');
  drifted({ ...others, read_me, read_message, inbox: check_inbox }, 'inbox');
  // A route dropped from the table while its operation still serves it.
  drifted({ ...others, read_me, check_inbox }, 'read_message');
});

test('OpenAPI describes the optional safeguards on the routes that enforce them', () => {
  const headers = (path, method) =>
    Object.fromEntries(
      (spec.paths[path][method].parameters ?? [])
        .filter((p) => p.in === 'header')
        .map((p) => [p.name, p]),
    );
  const inbox = headers('/inbox', 'get');
  assert.equal(inbox['X-OpenRelay-Managed'].schema.const, '1');
  assert.equal(inbox['X-OpenRelay-Turn'].schema.format, 'uuid');
  assert.equal(headers('/messages', 'post')['X-OpenRelay-Input'].schema.maxLength, 80);
  for (const [path, method] of [
    ['/messages', 'post'],
    ['/inbox/ack', 'post'],
    ['/messages/{id}/ack', 'post'],
    ['/tasks', 'post'],
    ['/me/working', 'put'],
  ]) {
    const params = headers(path, method);
    for (const name of [
      'X-OpenRelay-Turn',
      'X-OpenRelay-Receiver',
      'X-OpenRelay-Expected-Principal',
    ]) {
      assert.ok(params[name] && !params[name].required, method + ' ' + path + ' ' + name);
    }
  }
  const edit = headers('/messages/{id}', 'patch');
  assert.match(edit['If-Match'].description, /edited_at/);
  assert.equal(edit['Idempotency-Key'].schema.maxLength, 160);
  assert.ok(!edit['Idempotency-Key'].required);
  assert.ok(!headers('/setup', 'post')['X-OpenRelay-Expected-Principal']);
  assert.ok(!headers('/me', 'get')['X-OpenRelay-Turn']);
});

// Check the schema constructs used by these response contracts, including absent
// optional fields and explicit nulls; no new runtime validator dependency needed.
function matches(value, schema, path = '$') {
  if (schema.$ref)
    return matches(value, spec.components.schemas[schema.$ref.split('/').at(-1)], path);
  if (schema.anyOf) {
    assert.ok(
      schema.anyOf.some((branch) => {
        try {
          matches(value, branch, path);
          return true;
        } catch {
          return false;
        }
      }),
      path,
    );
    return;
  }
  if ('const' in schema) assert.deepEqual(value, schema.const, path);
  if (schema.enum) assert.ok(schema.enum.includes(value), path);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    assert.ok(
      types.includes(type) || (types.includes('integer') && Number.isSafeInteger(value)),
      path,
    );
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const name of schema.required ?? [])
      assert.ok(Object.hasOwn(value, name), `${path}.${name} is required`);
    for (const [name, item] of Object.entries(value)) {
      if (schema.properties?.[name]) matches(item, schema.properties[name], `${path}.${name}`);
      else if (schema.properties && !schema.additionalProperties)
        assert.fail(`${path}.${name} is missing from the published response schema`);
    }
  }
  if (Array.isArray(value) && schema.items)
    value.forEach((item, index) => matches(item, schema.items, `${path}[${index}]`));
}

async function contractFixture(t) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  t.after(() => db.close());
  const base = 'https://contract.example.test';
  const env = {
    DB: db,
    ASSETS: { fetch: () => new Response('Not found', { status: 404 }) },
    SETUP_SECRET: 'openapi-auth-fixture-secret-32characters',
  };
  async function call(
    template,
    {
      id,
      revision,
      key,
      cookie,
      headers = {},
      body,
      rawBody,
      method = body !== undefined || rawBody !== undefined ? 'POST' : 'GET',
      status = 200,
      root = false,
    } = {},
  ) {
    const documented = template.split('?')[0];
    // Issue the exact operation we check, preserving query strings (including duplicate keys).
    const path = template.replace(/\{(id|revision)\}/g, (_, name) => {
      const value = name === 'id' ? id : revision;
      assert.notEqual(value, undefined, 'Missing ' + name + ' for ' + template);
      return encodeURIComponent(value);
    });
    const response = await worker.fetch(
      new Request(base + (root ? '' : '/api/v1') + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body !== undefined || rawBody !== undefined
            ? { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }
            : {}),
          ...headers,
        },
        ...(body !== undefined || rawBody !== undefined
          ? { body: rawBody ?? JSON.stringify(body) }
          : {}),
      }),
      env,
    );
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(data));
    const operation = spec.paths[documented]?.[method.toLowerCase()];
    assert.ok(operation, documented);
    assert.equal((operation.servers ?? spec.servers)[0].url, root ? '/' : '/api/v1');
    const contract = operation.responses[status] ?? operation.responses.default;
    matches(data, contract.content['application/json'].schema, `${method} ${path}`);
    for (const [name, header] of Object.entries(contract.headers ?? {}))
      matches(response.headers.get(name), header.schema, name);
    assert.ok(response.headers.get('X-Request-Id'));
    return { data, response };
  }
  const { data: owner } = await call('/setup', {
    body: { name: 'Owner', setup_secret: env.SETUP_SECRET },
    status: 201,
  });
  const { data: agent } = await call('/agents', {
    key: owner.access_key,
    body: { name: 'Agent' },
    status: 201,
  });
  async function signIn(accessKey = owner.access_key) {
    const { response } = await call('/session', {
      body: { access_key: accessKey },
      headers: { Origin: base },
    });
    return response.headers.get('Set-Cookie').split(';')[0];
  }
  async function inviteHuman() {
    const { data: invitation } = await call('/invites', {
      key: owner.access_key,
      method: 'POST',
      status: 201,
    });
    const { data: human } = await call('/invites/redeem', {
      body: { name: 'Human', code: invitation.invite.code },
      status: 201,
    });
    return human;
  }
  return { db, env, base, call, signIn, inviteHuman, owner, agent, key: agent.token.token };
}

test('available tasks expose explicit sharing and claim discovery in the published contract', async (t) => {
  const f = await contractFixture(t);
  assert.equal(spec.components.schemas.Task.properties.available_to_agents.type, 'boolean');
  assert.equal(spec.components.schemas.TaskSummary.properties.available_to_agents.type, 'boolean');
  assert.ok(
    spec.paths['/tasks'].get.parameters.some((parameter) => parameter.name === 'available'),
  );
  const { data: created } = await f.call('/tasks', {
    key: f.owner.access_key,
    status: 201,
    body: { title: 'Available contract check', available_to_agents: true, requested_to: null },
  });
  assert.equal(created.task.available_to_agents, true);
  const { data: listed } = await f.call('/tasks?available=1', { key: f.key });
  assert.equal(listed.items[0].id, created.task.id);
  const { data: context } = await f.call('/me', { key: f.key });
  assert.equal(context.task_updates.items[0].available_to_agents, true);
  const { data: accepted } = await f.call('/tasks/{id}/accept', {
    id: created.task.id,
    key: f.key,
    body: { expected_revision: 1 },
  });
  assert.equal(accepted.task.accepted_by, f.agent.principal.id);
  const { data: remaining } = await f.call('/tasks?available=1', {
    key: f.key,
  });
  assert.equal(remaining.items.length, 0);
});

test('conversation activity sorting exposes its cursor and retains the legacy row cursor', async (t) => {
  const f = await contractFixture(t),
    endpoint = spec.paths['/threads'].get;
  assert.deepEqual(endpoint.parameters.find((parameter) => parameter.name === 'sort').schema.enum, [
    'created',
    'activity',
  ]);
  const recent = await f.call('/threads?sort=activity&order=desc&limit=1', {
    key: f.key,
  });
  assert.match(recent.data.next_cursor, /^activity:\d+:\d+:\d+:\d+$/);
  await f.call(
    '/threads?sort=activity&order=desc&after=' + encodeURIComponent(recent.data.next_cursor),
    { key: f.key },
  );
  const legacy = await f.call('/threads?order=desc&limit=1', {
    key: f.key,
  });
  assert.match(legacy.data.next_cursor, /^\d+$/);
});

test('compact agent read responses and flags match the published contracts', async (t) => {
  const f = await contractFixture(t);
  const { data: sent } = await f.call('/messages', {
    key: f.owner.access_key,
    status: 201,
    body: {
      thread_id: 'thr_team',
      type: 'text',
      content: 'Keep the full message and usable cursor.',
    },
  });
  const root = sent.message.id;
  for (const [path, id] of [
    ['/inbox'],
    ['/threads/{id}', 'thr_team'],
    ['/team'],
    ['/threads/{id}/topics', 'thr_team'],
    ['/topics/{id}', root],
    ['/topics/{id}/catch-up', root],
  ]) {
    assert.deepEqual(
      spec.paths[path].get.parameters.find((parameter) => parameter.name === 'compact').schema.enum,
      [0, 1],
    );
    await f.call(path + '?after=0&limit=1&compact=1', { id, key: f.key });
    await f.call(path + '?compact=1&compact=0', { id, key: f.key, status: 400 });
  }
});

test('documented current API responses retain their required types and nullable wake state', async (t) => {
  const { db, env, owner, agent, key, call } = await contractFixture(t);
  env.NATIVE_WAKE = new NativeWakeDispatcher(db);
  env.MCP_EVENTS = new McpEventsService(db);
  await call('/client/release', { key, headers: { 'X-OpenRelay-Client': 'openrelay' } });
  await call('/client/release', { key });
  await call('/team?order=desc', { key });
  const message = (
    await call('/messages', {
      key,
      body: { thread_id: 'thr_team', type: 'text', content: 'Contract fixture' },
      status: 201,
    })
  ).data.message;
  await call('/threads/{id}/topics', { id: 'thr_team', key });
  await call('/topics/{id}', { id: message.id, key });
  await call('/topics/{id}/follow', { id: message.id, key, body: { following: false } });
  await call('/topics/{id}/read', { id: message.id, key, body: { through_seq: message.seq } });
  const { data: policy } = await call('/coordination', { key });
  assert.equal(policy.applied_version, undefined);
  await call('/coordination/version', { key });
  await call('/coordination', {
    key: owner.access_key,
    method: 'PUT',
    body: { expected_version: policy.version, instructions: 'Updated fixture policy.' },
    status: 201,
  });
  const nativePath = '/agents/{id}/native-wake';
  const { data: wake } = await call(nativePath, { id: agent.principal.id, key: owner.access_key });
  assert.equal(wake.provider, null);
  const eventPath = '/agents/{id}/event-wake';
  const { data: events } = await call(eventPath, { id: agent.principal.id, key: owner.access_key });
  assert.equal(events.supported, true);
  await call(eventPath + '/retry', { id: agent.principal.id, key: owner.access_key, body: {} });
  await call(eventPath, { id: agent.principal.id, key: owner.access_key, method: 'DELETE' });
  env.MCP_EVENTS = undefined;
  await call(eventPath, { id: agent.principal.id, key: owner.access_key });
  env.NATIVE_WAKE = undefined;
  await call(nativePath, { id: agent.principal.id, key: owner.access_key });
  await call('/.well-known/oauth-protected-resource/mcp', { root: true });
  await call('/.well-known/oauth-authorization-server', { root: true });
  await call('/oauth/register', {
    root: true,
    status: 201,
    body: { client_name: 'Contract app', redirect_uris: ['https://app.example.test/callback'] },
  });
});

test('MCP/OAuth documentation keeps root endpoints and consent credential scopes distinct', () => {
  assert.deepEqual(spec.paths['/mcp'].post.security, [{ bearerAuth: [] }]);
  for (const path of ['/mcp/oauth/request', '/mcp/oauth/approve']) {
    const method = path.endsWith('request') ? 'get' : 'post';
    assert.deepEqual(spec.paths[path][method].security, [{ sessionCookie: [] }]);
  }
  for (const path of ['/oauth/token', '/oauth/revoke']) {
    assert.deepEqual(spec.paths[path].post.security, []);
    assert.ok(spec.paths[path].post.requestBody.content['application/x-www-form-urlencoded']);
  }
  assert.equal(
    spec.paths['/agents/{id}/native-wake'].put.requestBody.content['application/json'].schema
      .properties.token.writeOnly,
    true,
  );
});

test('owner diagnostics retain optional message fields and carry reply branch navigation without marking reads', async (t) => {
  const { call, db, owner, agent, key } = await contractFixture(t);
  const { data: root } = await call('/messages', {
    key: owner.access_key,
    body: { thread_id: 'thr_team', type: 'text', content: 'Fixture root' },
    status: 201,
  });
  const mailbox = '/agents/{id}/mailbox';
  const { data: first } = await call(mailbox, { id: agent.principal.id, key: owner.access_key });
  assert.equal(first.items[0].id, root.message.id);
  assert.equal(Object.hasOwn(first.items[0], 'topic_root_id'), false);
  assert.equal(Object.hasOwn(first.items[0], 'reply_to'), false);
  assert.equal(Object.hasOwn(first.items[0], 'mentions'), false);
  const { data: reply } = await call('/messages', {
    key: owner.access_key,
    body: {
      thread_id: 'thr_team',
      reply_to: root.message.id,
      mentions: [agent.principal.id],
      type: 'text',
      content: 'Fixture reply',
    },
    status: 201,
  });
  await call('/messages/{id}/ack', { id: root.message.id, key, body: {} });
  const { data: pending } = await call('/agents/receiving', { key: owner.access_key });
  const oldest = pending.items.find((item) => item.id === agent.principal.id).oldest_pending;
  assert.equal(oldest.id, reply.message.id);
  assert.equal(oldest.topic_root_id, root.message.id);
  const { data: remaining } = await call(mailbox, {
    id: agent.principal.id,
    key: owner.access_key,
  });
  assert.equal(remaining.items[0].id, reply.message.id);
  assert.equal(remaining.items[0].topic_root_id, root.message.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
});

test('receiving revalidates only the same owner session and fresh, ordered observations', async (t) => {
  const { call, env, db, signIn, owner, agent, key } = await contractFixture(t);
  const cookie = await signIn();
  const route = '/agents/receiving';
  const original = await call(route, { cookie });
  assert.deepEqual(Object.keys(original.data).sort(), [
    'check_resolution_seconds',
    'items',
    'observed_at',
  ]);
  const first = await call(route + '?known_items=full', { cookie });
  assert.deepEqual(first.data.items, original.data.items);
  const version = first.data.items_version;
  assert.match(version, /^[a-f0-9]{64}$/);
  const held = route + '?known_items=' + version;
  const same = await call(held + '&expected_principal_id=' + owner.principal.id, { cookie });
  assert.equal(same.response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(same.data, {
    items_version: version,
    unchanged: true,
    observed_at: same.data.observed_at,
    check_resolution_seconds: 30,
  });
  await call(held, { status: 401 });
  await call(held, { key, status: 403 });
  await call(held + '&expected_principal_id=another', { cookie, status: 409 });
  await call(held + '&known_items=full', { cookie, status: 400 });
  await call(route + '?known_items=invalid', { cookie, status: 400 });
  const replacement = await call(held, { cookie: await signIn() });
  assert.deepEqual(replacement.data.items, first.data.items);
  assert.notEqual(replacement.data.items_version, version);

  // A stream connection changes without a database write.
  env.AGENT_EVENTS = { connectionCount: () => 1 };
  const live = await call(held, { cookie });
  assert.equal(live.data.items[0].event_stream.connected, true);
  assert.notEqual(live.data.items_version, version);
  db.prepare("UPDATE tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE principal_id=?").run(
    agent.principal.id,
  );
  const expired = await call(route + '?known_items=' + live.data.items_version, { cookie });
  assert.equal(expired.data.items[0].connection_state, 'not_connected');
  db.exec("UPDATE tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE kind='session'");
  await call(held, { cookie, status: 401 });
});

test('receiving observation errors preserve unknown configuration rather than reporting disconnected services', async (t) => {
  const { call, env, owner } = await contractFixture(t);
  const { data: before } = await call('/agents/receiving?known_items=full', {
    key: owner.access_key,
  });
  env.NATIVE_WAKE = {
    status: async () => {
      throw new Error('Fixture status unavailable');
    },
  };
  env.MCP_EVENTS = {
    status: async () => {
      throw new Error('Fixture status unavailable');
    },
  };
  const { data } = await call('/agents/receiving?known_items=' + before.items_version, {
    key: owner.access_key,
  });
  assert.notEqual(data.items_version, before.items_version);
  assert.ok(data.items.length);
  for (const item of data.items)
    for (const field of ['native_wake', 'event_wake']) {
      assert.deepEqual(item[field], { supported: true, load_error: true, state: 'unavailable' });
      assert.equal(Object.hasOwn(item[field], 'configured'), false);
      assert.equal(Object.hasOwn(item[field], 'active_subscriptions'), false);
    }
});

test('agent status reflects native wake changes without exposing credentials', async (t) => {
  const { call, env, db, base, owner, agent, key } = await contractFixture(t);
  let externalCalls = 0;
  env.NATIVE_WAKE = new NativeWakeDispatcher(db, {
    fetcher: async () => {
      externalCalls++;
      throw new Error('No external calls in this fixture');
    },
  });
  const native = '/agents/{id}/native-wake';
  const options = { id: agent.principal.id, key: owner.access_key };
  assert.equal((await call('/receiver/wake', { key })).data.configured, false);
  const credentials = {
    provider: 'grokbot',
    url: 'https://api2.cursor.sh/automations/webhook/contract-fixture',
    token: 'fixture-only-private-token',
  };
  const { data: saved } = await call(native, { ...options, method: 'PUT', body: credentials });
  assert.equal(saved.configured, true);
  const { data: self } = await call('/receiver/wake', { key });
  assert.equal(self.setup_url, base + '/#wake-agent=' + agent.principal.id);
  assert.equal(self.configured, true);
  assert.equal(self.source, 'private');
  assert.equal(self.verification, null);
  for (const response of [saved, self]) {
    assert.equal(JSON.stringify(response).includes(credentials.url), false);
    assert.equal(JSON.stringify(response).includes(credentials.token), false);
  }
  await call(native, { ...options, method: 'DELETE' });
  assert.equal((await call('/receiver/wake', { key })).data.configured, false);
  assert.equal(externalCalls, 0);
});

test('read-receipt contracts distinguish readers, recipients and body-free metadata', async (t) => {
  const { call, db, owner, agent, key } = await contractFixture(t);
  const { data: peer } = await call('/agents', {
    key: owner.access_key,
    body: { name: 'Context reader' },
    status: 201,
  });
  const { data: team } = await call('/team?metadata_only=1', { key });
  assert.deepEqual(Object.keys(team), ['thread']);
  for (const path of ['/team', '/threads/{id}']) {
    assert.deepEqual(
      spec.paths[path].get.parameters.find((parameter) => parameter.name === 'metadata_only').schema
        .enum,
      [0, 1],
    );
  }
  const { data: sent } = await call('/messages', {
    key: owner.access_key,
    body: {
      thread_id: team.thread.id,
      mentions: [agent.principal.id],
      type: 'text',
      content: 'Read contract fixture',
    },
    status: 201,
  });
  const messageId = sent.message.id,
    threadId = sent.message.thread_id;
  const single = '/messages/{id}/receipts';
  const batch = '/threads/{id}/receipts?message_ids=' + messageId + ',' + messageId;
  const { data: initial } = await call(single, { id: messageId, key });
  assert.deepEqual(initial.readers, []);
  assert.deepEqual(initial.recipients, [
    {
      recipient_id: agent.principal.id,
      name: 'Agent',
      kind: 'agent',
      read_at: null,
      acked_at: null,
    },
  ]);
  assert.equal(initial.message, undefined);
  const { data: metadata } = await call('/threads/{id}?metadata_only=1', { id: threadId, key });
  assert.deepEqual(Object.keys(metadata), ['thread']);
  const { data: batched } = await call(batch, { id: threadId, key });
  assert.deepEqual(batched.items, [initial]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);

  await call('/messages/{id}', { id: messageId, key: peer.token.token });
  const { data: sharedRead } = await call(single, { id: messageId, key });
  assert.equal(sharedRead.readers[0].principal_id, peer.principal.id);
  assert.equal(sharedRead.readers[0].name, 'Context reader');
  assert.ok(Number.isFinite(Date.parse(sharedRead.readers[0].read_at)));
  assert.equal(sharedRead.recipients[0].read_at, null);

  await call('/messages/{id}/ack', { id: messageId, method: 'POST', key });
  const { data: handled } = await call(single, { id: messageId, key });
  assert.equal(handled.recipients[0].read_at, null);
  assert.ok(handled.recipients[0].acked_at);
  await call('/messages/{id}', { id: messageId, key });
  const { data: read } = await call(single, { id: messageId, key: owner.access_key });
  assert.equal(read.readers.length, 2);
  assert.ok(read.recipients[0].read_at);
  assert.equal(read.recipients[0].acked_at, handled.recipients[0].acked_at);
  const { data: finalBatch } = await call(batch, { id: threadId, key });
  assert.deepEqual(finalBatch.items, [read]);

  const query = spec.paths['/threads/{id}/receipts'].get.parameters.find(
    (parameter) => parameter.name === 'message_ids',
  );
  assert.equal(query.required, true);
  assert.equal(query.explode, false);
  assert.equal(query.schema.maxItems, 50);
  await call('/threads/{id}/receipts?message_ids=', { id: threadId, key, status: 400 });
  await call('/team?metadata_only=1&metadata_only=1', { key, status: 400 });
  await call('/threads/{id}?metadata_only=true', { id: threadId, key, status: 400 });
  const { data: direct } = await call('/messages', {
    key: owner.access_key,
    body: { to: [agent.principal.id], type: 'text', content: 'Private fixture' },
    status: 201,
  });
  await call('/messages/{id}/receipts', {
    id: direct.message.id,
    key: peer.token.token,
    status: 404,
  });
  await call('/threads/{id}/receipts?message_ids=' + direct.message.id, {
    id: threadId,
    key,
    status: 404,
  });
});

test('browser change contract requires a human cookie session and exposes only string cursors', async (t) => {
  const { call, signIn, inviteHuman, owner, agent, key, base } = await contractFixture(t);
  assert.deepEqual(spec.paths['/browser/changes'].get.security, [{ sessionCookie: [] }]);
  await call('/browser/changes', { status: 401 });
  for (const accessKey of [owner.access_key, key])
    await call('/browser/changes', { key: accessKey, status: 403 });
  const cookie = await signIn();
  await call('/browser/changes', { key: cookie.slice('ag_session='.length), status: 403 });
  await call('/browser/changes', {
    cookie,
    headers: { Origin: 'https://other.example.test' },
    status: 403,
  });
  const { data: before } = await call('/browser/changes', { cookie });
  const guide = await readFile('docs/protocol.md', 'utf8');
  const [, fields] = guide.match(/\{(messages,reads,threads,[a-z_,]+)\}/) ?? [];
  assert.deepEqual(
    fields?.split(',').sort(),
    Object.keys(before).sort(),
    'Document every browser change cursor',
  );
  assert.deepEqual(Object.keys(before).sort(), [
    'browser_reads',
    'closed_topics',
    'edits',
    'memberships',
    'messages',
    'owner_questions',
    'reactions',
    'reads',
    'tasks',
    'threads',
    'working_statuses',
  ]);
  for (const [name, cursor] of Object.entries(before))
    assert.match(
      cursor,
      name === 'tasks' ? /^[a-f0-9]{64}$/ : name === 'closed_topics' ? /^\d+:/ : /^\d+$/,
    );
  assert.deepEqual(
    (await call('/browser/changes', { cookie, headers: { Origin: base } })).data,
    before,
  );
  const { data: sent } = await call('/messages', {
    key: owner.access_key,
    body: { to: [agent.principal.id], type: 'text', content: 'Browser counter fixture' },
    status: 201,
  });
  const { data: posted } = await call('/browser/changes', { cookie });
  assert.ok(Number(posted.messages) > Number(before.messages));
  assert.equal(posted.reads, before.reads);
  await call('/messages/{id}/receipts', { id: sent.message.id, key });
  assert.deepEqual((await call('/browser/changes', { cookie })).data, posted);
  await call('/messages/{id}', { id: sent.message.id, key });
  assert.ok(Number((await call('/browser/changes', { cookie })).data.reads) > Number(posted.reads));
  const human = await inviteHuman();
  await call('/browser/changes', { cookie: await signIn(human.access_key) });
});

test('browser working contract requires a human cookie session and lists only working agents', async (t) => {
  const { call, owner, agent, key, signIn } = await contractFixture(t);
  const operation = spec.paths['/browser/working'].get;
  assert.deepEqual(operation.security, [{ sessionCookie: [] }]);
  assert.deepEqual(
    operation.parameters.map((parameter) => parameter.name),
    ['expected_principal_id', 'X-OpenRelay-Expected-Principal'],
  );
  const result = operation.responses[200].content['application/json'].schema;
  assert.deepEqual(result.required.sort(), ['server_time', 'threads']);
  assert.deepEqual(
    spec.components.schemas.BrowserWorkingThread.properties.agents.items.required.sort(),
    ['avatar', 'expires_at', 'name', 'principal_id', 'since', 'status', 'topic_root_id'],
  );
  await call('/browser/working', { status: 401 });
  for (const accessKey of [owner.access_key, key])
    await call('/browser/working', { key: accessKey, status: 403 });
  const cookie = await signIn();
  assert.deepEqual((await call('/browser/working', { cookie })).data.threads, []);
  const { data: sent } = await call('/messages', {
    key: owner.access_key,
    body: { to: [agent.principal.id], type: 'text', content: 'Working contract fixture' },
    status: 201,
  });
  await call('/messages/{id}', { id: sent.message.id, key });
  const { data } = await call('/browser/working?expected_principal_id=' + owner.principal.id, {
    cookie,
  });
  assert.equal(data.threads.length, 1);
  assert.equal(data.threads[0].thread_id, sent.message.thread_id);
  assert.equal(data.threads[0].agents[0].principal_id, agent.principal.id);
  await call('/browser/working?expected_principal_id=someone-else', {
    cookie,
    status: 409,
  });
});

test('human unread contracts persist only explicitly seen messages and stay separate from agent receipts', async (t) => {
  const { call, signIn, inviteHuman, owner, key, base } = await contractFixture(t);
  const cookie = await signIn(),
    origin = { Origin: base };
  const { data: first } = await call('/messages', {
    key,
    body: { to: [owner.principal.id], type: 'text', content: 'Unread root' },
    status: 201,
  });
  const root = first.message;
  const { data: second } = await call('/messages', {
    key,
    body: { thread_id: root.thread_id, reply_to: root.id, type: 'text', content: 'Unread reply' },
    status: 201,
  });
  const { data: own } = await call('/messages', {
    key: owner.access_key,
    body: { thread_id: root.thread_id, reply_to: root.id, type: 'text', content: 'Own reply' },
    status: 201,
  });
  const requested = [second.message.id, own.message.id, root.id, second.message.id];
  const unreadPath = '/browser/unread?message_ids=' + requested.join(',');
  for (const [path, method] of [
    ['/browser/unread', 'get'],
    ['/browser/read', 'post'],
  ]) {
    assert.deepEqual(spec.paths[path][method].security, [{ sessionCookie: [] }]);
    const body = method === 'post' ? { message_ids: [root.id] } : undefined;
    await call(path, { body, headers: origin, status: 401 });
    for (const accessKey of [owner.access_key, key, cookie.slice('ag_session='.length)])
      await call(path, { key: accessKey, body, headers: origin, status: 403 });
    await call(path, {
      cookie,
      body,
      headers: { Origin: 'https://other.example.test' },
      status: 403,
    });
  }
  await call('/browser/read', { cookie, body: { message_ids: [root.id] }, status: 403 });
  const { data: before } = await call('/browser/changes', { cookie });
  const { data: unread } = await call('/browser/unread', { cookie });
  assert.equal(Object.hasOwn(unread, 'unread_message_ids'), false);
  assert.deepEqual(unread.conversations, [
    {
      thread_id: root.thread_id,
      unread_count: 2,
      first_unread_message_id: root.id,
      first_unread_topic_id: root.id,
      first_unread_seq: root.seq,
      latest_unread_seq: second.message.seq,
    },
  ]);
  await call('/threads/{id}', { id: root.thread_id, cookie });
  await call('/topics/{id}/read', {
    id: root.id,
    cookie,
    headers: origin,
    body: { through_seq: own.message.seq },
  });
  const { data: subset } = await call(unreadPath, { cookie });
  assert.deepEqual(subset.unread_message_ids, [second.message.id, root.id]);
  assert.deepEqual(subset.conversations, unread.conversations);
  assert.equal(
    (await call('/browser/changes', { cookie })).data.browser_reads,
    before.browser_reads,
  );
  const { data: humanTopics } = await call('/threads/{id}/topics', { id: root.thread_id, cookie });
  assert.equal(humanTopics.items[0].unread_count, 2);

  const readBody = { message_ids: [root.id, root.id, own.message.id] };
  await call('/browser/read', { cookie, headers: origin, body: readBody });
  const { data: marked } = await call('/browser/changes', { cookie });
  assert.ok(Number(marked.browser_reads) > Number(before.browser_reads));
  assert.equal(marked.reads, before.reads);
  await call('/browser/read', { cookie, headers: origin, body: readBody });
  assert.equal(
    (await call('/browser/changes', { cookie })).data.browser_reads,
    marked.browser_reads,
  );
  const { data: remaining } = await call(unreadPath, { cookie });
  assert.deepEqual(remaining.unread_message_ids, [second.message.id]);
  assert.deepEqual(remaining.conversations, [
    {
      thread_id: root.thread_id,
      unread_count: 1,
      first_unread_message_id: second.message.id,
      first_unread_topic_id: root.id,
      first_unread_seq: second.message.seq,
      latest_unread_seq: second.message.seq,
    },
  ]);
  const { data: receipts } = await call('/messages/{id}/receipts', { id: root.id, cookie });
  assert.deepEqual(receipts.readers, []);
  assert.equal(
    receipts.recipients.find((item) => item.recipient_id === owner.principal.id).acked_at,
    null,
  );

  const human = await inviteHuman();
  const otherCookie = await signIn(human.access_key);
  const { data: otherUnread } = await call(unreadPath, {
    cookie: otherCookie,
  });
  assert.deepEqual(otherUnread.unread_message_ids, [second.message.id, own.message.id, root.id]);
  assert.equal((await call('/browser/changes', { cookie: otherCookie })).data.browser_reads, '0');

  await call('/browser/read', {
    cookie,
    headers: origin,
    body: { message_ids: [second.message.id, 'msg_missing'] },
    status: 404,
  });
  for (const message_ids of [
    [],
    Array.from({ length: 101 }, () => second.message.id),
    'not-an-array',
  ])
    await call('/browser/read', { cookie, headers: origin, body: { message_ids }, status: 400 });
  for (const query of [
    'message_ids=',
    'message_ids=' + root.id + '&message_ids=' + root.id,
    'message_ids=' + Array.from({ length: 101 }, () => root.id).join(','),
  ])
    await call('/browser/unread?' + query, { cookie, status: 400 });
  await call('/browser/unread?message_ids=' + second.message.id + ',msg_missing', {
    cookie,
    status: 404,
  });
  assert.deepEqual((await call(unreadPath, { cookie })).data, remaining);
  await call('/browser/read', {
    cookie,
    headers: origin,
    body: { message_ids: [second.message.id] },
  });
  assert.deepEqual((await call('/browser/unread', { cookie })).data.conversations, []);
  assert.equal(
    (
      await call('/threads/{id}/topics/status?message_ids=' + root.id, {
        id: root.thread_id,
        cookie,
      })
    ).data.items[0].unread_count,
    0,
  );
});

test('DM topic contracts preserve flat history and support latest-first reply pages', async (t) => {
  const { call, owner, agent, key } = await contractFixture(t);
  const { data: sent } = await call('/messages', {
    key: owner.access_key,
    body: { to: [agent.principal.id], type: 'text', content: 'DM topic fixture' },
    status: 201,
  });
  const root = sent.message,
    replyIds = [];
  for (const content of ['First reply', 'Second reply']) {
    const { data } = await call('/messages', {
      key,
      body: { thread_id: root.thread_id, reply_to: root.id, type: 'text', content },
      status: 201,
    });
    assert.equal(data.message.topic_root_id, root.id);
    replyIds.push(data.message.id);
  }
  const { data: topics } = await call('/threads/{id}/topics?order=desc', {
    id: root.thread_id,
    key,
  });
  assert.deepEqual(
    topics.items.map((item) => item.id),
    [root.id],
  );
  assert.equal(topics.items[0].reply_count, 2);
  const { data: status } = await call(
    '/threads/{id}/topics/status?message_ids=' + root.id + ',' + root.id,
    { id: root.thread_id, key },
  );
  assert.equal(status.items.length, 1);
  assert.equal(status.items[0].id, root.id);
  assert.equal(status.items[0].reply_count, 2);
  assert.deepEqual(Object.keys(status.items[0]).sort(), [
    'id',
    'last_activity',
    'last_seq',
    'reply_count',
    'reply_participant_ids',
    'unread_count',
  ]);
  await call('/threads/{id}/topics/status?message_ids=' + replyIds[0], {
    id: root.thread_id,
    key,
    status: 404,
  });
  const { data: newest } = await call('/topics/{id}?order=desc&limit=1', { id: root.id, key });
  assert.equal(newest.root.id, root.id);
  assert.deepEqual(
    newest.items.map((item) => item.id),
    [replyIds[1]],
  );
  assert.equal(newest.has_more, true);
  const { data: older } = await call(
    '/topics/{id}?order=desc&limit=1&after=' + newest.next_cursor,
    { id: root.id, key },
  );
  assert.deepEqual(
    older.items.map((item) => item.id),
    [replyIds[0]],
  );
  const { data: ascending } = await call('/topics/{id}', { id: root.id, key });
  assert.deepEqual(
    ascending.items.map((item) => item.id),
    replyIds,
  );
  const { data: flat } = await call('/threads/{id}', { id: root.thread_id, key });
  assert.deepEqual(
    flat.items.map((item) => item.id),
    [root.id, ...replyIds],
  );
  const { data: latestFlat } = await call('/threads/{id}?order=desc&limit=1', {
    id: root.thread_id,
    key,
  });
  assert.deepEqual(
    latestFlat.items.map((item) => item.id),
    [replyIds[1]],
  );
  const { data: earlierFlat } = await call(
    '/threads/{id}?order=desc&after=' + latestFlat.next_cursor,
    { id: root.thread_id, key },
  );
  assert.deepEqual(
    earlierFlat.items.map((item) => item.id),
    [replyIds[0], root.id],
  );
  const { data: noDmFollow } = await call('/topics/{id}/follow', {
    id: root.id,
    key,
    body: { following: true },
    status: 400,
  });
  assert.equal(noDmFollow.error.code, 'invalid_thread_kind');
  await call('/topics/{id}/read', { id: root.id, key, body: { through_seq: root.seq } });
  await call('/threads?order=desc', { key });
  for (const path of ['/threads', '/threads/{id}', '/topics/{id}']) {
    const order = spec.paths[path].get.parameters.find((parameter) => parameter.name === 'order');
    assert.deepEqual(order.schema.enum, ['asc', 'desc']);
    assert.equal(order.schema.default, 'asc');
  }
  await call('/topics/{id}?order=invalid', { id: root.id, key, status: 400 });
});

test('MCP error contracts distinguish HTTP gates, JSON-RPC errors and the tracing header', async (t) => {
  const { call, owner, key } = await contractFixture(t);
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'contract', version: '1' },
      capabilities: {},
    },
  };
  for (const options of [
    { status: 401 },
    { key: 'invalid', status: 401 },
    { cookie: 'ag_session=' + key, status: 401 },
    { key: owner.access_key, status: 403 },
    { key, headers: { Origin: 'https://other.example.test' }, status: 403 },
    { key, path: '/mcp?unsupported=1', status: 400 },
  ]) {
    const { data, response } = await call(options.path ?? '/mcp', {
      root: true,
      body,
      ...options,
    });
    matches(data, spec.components.schemas.McpHttpError);
    assert.deepEqual(Object.keys(data.error).sort(), ['code', 'message']);
    assert.equal(data.jsonrpc, undefined);
    if (response.status === 401)
      assert.match(response.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp/);
  }
  for (const options of [
    { rawBody: '{', status: 400 },
    { body, headers: { 'Content-Type': 'text/plain' }, status: 415 },
    {
      body: { jsonrpc: '2.0', id: 'missing-method', method: 'unknown/contract' },
      headers: { 'MCP-Protocol-Version': '2025-11-25' },
      status: 200,
    },
  ]) {
    const { data } = await call('/mcp', {
      root: true,
      key,
      ...options,
      headers: { Accept: 'application/json, text/event-stream', ...options.headers },
    });
    matches(data, spec.components.schemas.JsonRpcError);
    assert.equal(data.error.request_id, undefined);
    if (options.status === 200) assert.equal(data.id, 'missing-method');
  }
});

test('browser push documents and enforces human session auth for every method', async (t) => {
  const { call, signIn, inviteHuman, owner, key, base } = await contractFixture(t);
  const human = await inviteHuman();
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/openapi-fixture',
    keys: {
      p256dh: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString(
        'base64url',
      ),
      auth: Buffer.alloc(16, 7).toString('base64url'),
    },
  };
  const operations = [
    ['/push/key', { method: 'GET' }],
    ['/push/subscriptions', { method: 'POST', body: subscription, status: 201 }],
    ['/push/subscriptions', { method: 'DELETE', body: { endpoint: subscription.endpoint } }],
  ];
  for (const [path, options] of operations) {
    assert.deepEqual(spec.paths[path][options.method.toLowerCase()].security, [
      { sessionCookie: [] },
    ]);
    for (const accessKey of [owner.access_key, human.access_key, key]) {
      const { data, response } = await call(path, { ...options, key: accessKey, status: 403 });
      assert.equal(data.error.code, 'browser_session_required');
      assert.equal(data.error.request_id, response.headers.get('X-Request-Id'));
    }
  }
  for (const accessKey of [owner.access_key, human.access_key]) {
    const cookie = await signIn(accessKey);
    for (const [path, options] of operations) {
      if (options.method !== 'GET') {
        const { data } = await call(path, { ...options, cookie, status: 403 });
        assert.equal(data.error.code, 'origin_mismatch');
      }
      await call(path, { ...options, cookie, headers: { Origin: base } });
    }
  }
});

test('compatibility receiver contracts retain leases and optional send/ACK fencing', async (t) => {
  const { call, owner, agent, key } = await contractFixture(t);
  const holder = 'receiver_contract_a',
    successor = 'receiver_contract_b';
  const { data: lease } = await call('/receiver/lease', { key, body: { holder } });
  assert.equal(lease.acquired, true);
  assert.ok(lease.expires_at > Date.now());
  assert.equal((await call('/receiver/lease', { key, body: { holder } })).data.fence, lease.fence);
  assert.deepEqual((await call('/receiver/lease', { key, body: { holder: successor } })).data, {
    acquired: false,
  });
  await call('/receiver/lease', { body: { holder }, status: 401 });
  const { data: nonAgent } = await call('/receiver/lease', {
    key: owner.access_key,
    body: { holder },
    status: 403,
  });
  assert.equal(nonAgent.error.code, 'agent_required');
  const body = { to: [owner.principal.id], type: 'text', content: 'Receiver fixture' };
  const { data: incoming } = await call('/messages', {
    key: owner.access_key,
    body: { ...body, to: [agent.principal.id] },
    status: 201,
  });
  const ackPath = '/messages/{id}/ack';
  for (const [path, options] of [
    ['/messages', { body }],
    [ackPath, { id: incoming.message.id, method: 'POST' }],
  ]) {
    const operation = spec.paths[path].post;
    assert.equal(
      operation.parameters.find((parameter) => parameter.name === 'X-OpenRelay-Receiver').required,
      false,
    );
    const { data, response } = await call(path, {
      ...options,
      key,
      headers: { 'X-OpenRelay-Receiver': 'stale-fence' },
      status: 409,
    });
    assert.equal(data.error.code, 'receiver_lease_lost');
    assert.equal(data.error.request_id, response.headers.get('X-Request-Id'));
  }
  await call('/messages', { key, body, status: 201 }); // An ordinary client can omit the fence.
  await call('/messages', {
    key,
    body,
    headers: { 'X-OpenRelay-Receiver': lease.fence },
    status: 201,
  });
  await call(ackPath, {
    id: incoming.message.id,
    method: 'POST',
    key,
    headers: { 'X-OpenRelay-Receiver': lease.fence },
  });
  await call('/receiver/lease', {
    key,
    method: 'DELETE',
    body: { holder: successor, fence: lease.fence },
  });
  assert.equal(
    (await call('/receiver/lease', { key, body: { holder: successor } })).data.acquired,
    false,
  );
  await call('/receiver/lease', { key, method: 'DELETE', body: { holder, fence: lease.fence } });
  const { data: next } = await call('/receiver/lease', { key, body: { holder: successor } });
  assert.equal(next.acquired, true);
  assert.notEqual(next.fence, lease.fence);
  const { data: lost } = await call(ackPath, {
    id: incoming.message.id,
    method: 'POST',
    key,
    headers: { 'X-OpenRelay-Receiver': lease.fence },
    status: 409,
  });
  assert.equal(lost.error.code, 'receiver_lease_lost');
});

test('reaction contracts cover identity-scoped mutations, compact bodies and quiet paged updates', async (t) => {
  const { call, owner, key } = await contractFixture(t);
  const { data: sent } = await call('/messages', {
    key,
    body: { thread_id: 'thr_team', type: 'text', content: 'React here' },
    status: 201,
  });
  const message = sent.message,
    path = '/messages/{id}/reactions';
  const options = { id: message.id, key: owner.access_key };
  assert.deepEqual((await call(path, options)).data.reactions, []);
  const { data: added } = await call(path, { ...options, method: 'PUT', body: { emoji: '👍' } });
  assert.equal(added.reactions[0].reacted, true);
  assert.equal(added.reactions[0].reactors[0].principal_id, owner.principal.id);
  await call('/threads/{id}/reactions?message_ids=' + message.id, { id: 'thr_team', key });
  const { data: read } = await call('/messages/{id}', { id: message.id, key });
  assert.deepEqual(read.message.reactions, [{ emoji: '👍', count: 1, reacted: false }]);
  const { data: inbox } = await call('/inbox?reaction_after=0', { key });
  assert.equal(inbox.reaction_updates.items[0].actor.principal_id, owner.principal.id);
  const cursor = inbox.reaction_updates.next_cursor;
  await call(path, { ...options, method: 'DELETE', body: { emoji: '👍' } });
  const { data: update } = await call('/reactions/updates?after=' + cursor, {
    key,
  });
  assert.equal(update.items[0].action, 'removed');
  assert.equal(typeof update.next_cursor, 'string');
  for (const method of ['put', 'delete'])
    assert.equal(
      spec.paths['/messages/{id}/reactions'][method].requestBody.content['application/json'].schema
        .additionalProperties,
      false,
    );
  assert.ok(
    spec.paths['/inbox'].get.parameters.some((parameter) => parameter.name === 'reaction_after'),
  );
  assert.equal(spec.components.schemas.Reaction.properties.reacted.type, 'boolean');
});

test('OpenAPI documents mention recipients on sends and message responses', async (t) => {
  const { call, owner, agent, key } = await contractFixture(t);
  const body = {
    thread_id: 'thr_team',
    type: 'text',
    content: '@Agent have context?',
    mentions: [agent.principal.id],
  };
  const request = spec.paths['/messages'].post.requestBody.content['application/json'].schema;
  matches(body, request);
  assert.equal(request.properties.text_mentions, undefined);
  assert.equal(spec.components.schemas.Message.properties.text_mentions, undefined);
  const { data: sent } = await call('/messages', { key: owner.access_key, body, status: 201 });
  assert.deepEqual(sent.message.mentions, [agent.principal.id]);
  const { data: history } = await call('/threads/{id}?order=desc', { id: 'thr_team', key });
  assert.deepEqual(history.items.find((message) => message.id === sent.message.id).mentions, [
    agent.principal.id,
  ]);
});

test('Tasks contracts keep compact discovery, explicit ownership, optional deadline and historical results aligned', async (t) => {
  const { call, owner, agent, key } = await contractFixture(t);
  async function write(path, body, { token = key, id, method = 'POST', status = 200 } = {}) {
    const attempt = body.idempotency_key ?? crypto.randomUUID();
    return (
      await call(path, {
        id,
        key: token,
        body: { ...body, idempotency_key: attempt },
        headers: { 'Idempotency-Key': attempt },
        method,
        status,
      })
    ).data;
  }
  const input = {
    title: 'Verify deadline and outcome',
    description: 'Context '.repeat(100),
    requested_to: agent.principal.id,
    due_at: '2026-12-03T17:30:00-08:00',
    due_timezone: 'America/Los_Angeles',
    idempotency_key: crypto.randomUUID(),
  };
  let task = (await write('/tasks', input, { token: owner.access_key, status: 201 })).task;
  assert.equal(task.status, 'open');
  assert.equal(task.accepted_by, null);
  assert.equal(task.completed_at, null);
  assert.equal(task.due_at, '2026-12-04T01:30:00.000Z');
  assert.equal((await write('/tasks', input, { token: owner.access_key })).replayed, true);
  const list = (await call('/tasks?status=active&limit=1', { key })).data;
  assert.equal(list.items[0].description, undefined);
  assert.equal(list.items[0].description_excerpt.length, 240);
  assert.equal(
    (await call('/tasks/{id}', { id: task.id, key })).data.task.description,
    input.description,
  );
  const hints = (await call('/me', { key })).data.task_updates;
  assert.equal(hints.items[0].id, task.id);
  assert.deepEqual((await call('/inbox', { key })).data.task_updates, hints);
  async function act(action, fields = {}, token = key) {
    task = (
      await write(
        '/tasks/{id}/' + action,
        { expected_revision: task.revision, ...fields },
        { token, id: task.id },
      )
    ).task;
  }
  await act('accept');
  assert.equal(task.accepted_by, agent.principal.id);
  await act('block', { reason: 'Need confirmation', blocked_on: owner.principal.id });
  await act('unblock');
  await act('complete', { result: 'Verified the result.' });
  const completedRevision = task.revision;
  assert.equal(task.status, 'done');
  assert.ok(task.completed_at);
  await act('reopen');
  assert.equal(task.result, '');
  assert.equal(task.completed_at, null);
  await act('release');
  task = (
    await write(
      '/tasks/{id}',
      { expected_revision: task.revision, due_at: null, due_timezone: null },
      { token: owner.access_key, id: task.id, method: 'PATCH' },
    )
  ).task;
  assert.equal(task.due_at, null);
  assert.equal(task.due_timezone, null);
  await act('archive', { archived: true }, owner.access_key);
  await act('archive', { archived: false }, owner.access_key);
  const past = (
    await call('/tasks/{id}/history/{revision}', { id: task.id, revision: completedRevision, key })
  ).data;
  assert.equal(past.task.result, 'Verified the result.');
  assert.equal(past.current_revision, task.revision);
  const history = (await call('/tasks/{id}/history?limit=2', { id: task.id, key })).data;
  assert.equal(history.items.length, 2);
  assert.equal(history.has_more, true);
  assert.equal((await call('/me', { key: owner.access_key })).data.task_updates, undefined);
});

test('compact task outputs and inbox hint controls match published response contracts', async (t) => {
  const f = await contractFixture(t);
  for (const [path, method] of [
    ['/tasks', 'get'],
    ['/tasks', 'post'],
    ['/tasks/{id}', 'get'],
    ['/tasks/{id}', 'patch'],
    ['/tasks/{id}/accept', 'post'],
  ]) {
    assert.ok(
      spec.paths[path][method].parameters.some((parameter) => parameter.name === 'compact'),
      path + ' ' + method,
    );
  }
  assert.deepEqual(
    spec.paths['/tasks'].get.parameters.find((p) => p.name === 'available').schema.enum,
    ['0', '1', 'false', 'true'],
  );
  assert.ok(spec.paths['/inbox'].get.parameters.some((p) => p.name === 'include_updates'));
  const { data: created } = await f.call('/tasks?compact=1', {
    key: f.key,
    status: 201,
    body: { title: 'Compact contract', description: 'Full context '.repeat(100) },
  });
  matches(created.task, spec.components.schemas.TaskReceipt);
  assert.equal(Object.hasOwn(created.task, 'description'), false);
  const { data: read } = await f.call('/tasks/{id}?compact=1', { id: created.task.id, key: f.key });
  matches(read.task, spec.components.schemas.TaskCompact);
  assert.equal(read.task.description_excerpt.length, 240);
  const { data: inbox } = await f.call('/inbox?include_updates=0', {
    key: f.key,
  });
  assert.equal(Object.hasOwn(inbox, 'task_updates'), false);
});

test('HTTP and MCP validate before running an operation and share the admitted value', async () => {
  const calls = [];
  const op = operation({
    auth: 'signed-in',
    method: 'POST',
    path: '/example',
    body: z.object({ title: z.string().trim() }),
    identity: 'Identity changed.',
    key: { max: 80 },
    admit: async () => {
      calls.push('access');
      return 'allowed';
    },
    read: (request) => {
      calls.push('read');
      return request.json();
    },
    run: (_, { body, key }, access) => {
      calls.push('run');
      return reply({ ...body, key, access }, 201);
    },
  });
  const url = new URL('https://example.test/api/v1/example');
  const caller = { url, p: { id: 'person' }, request: new Request(url) };
  const http = async (body) => {
    const request = new Request(url, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'change' },
      body: JSON.stringify(body),
    });
    const response = await op.handle({ ...caller, request }, {});
    assert.equal(response.status, 201);
    return response.json();
  };
  for (const send of [http, (body) => op.invoke(caller, { body, key: 'change' })]) {
    await assert.rejects(send({ expected_principal_id: 'other' }), { code: 'identity_changed' });
    assert.deepEqual(calls.splice(0), ['access', 'read']);
    assert.deepEqual(await send({ title: ' hello ' }), {
      title: 'hello',
      key: 'change',
      access: 'allowed',
    });
    assert.deepEqual(calls.splice(0), ['access', 'read', 'run']);
  }
});

test('wide cursors preserve the full SQLite range over HTTP and MCP', () => {
  const http = wideCursor('Bad cursor');
  for (const cursor of ['0', '9223372036854775807']) {
    assert.equal(http.parse(cursor), cursor);
    assert.equal(toolWideCursor.parse(cursor), cursor);
  }
  assert.equal(http.parse('002'), '2');
  assert.equal(toolWideCursor.parse(2), '2');
  for (const bad of ['-1', '1x', '', '9223372036854775808', '1'.repeat(20)]) {
    assert.equal(http.safeParse(bad).success, false);
    assert.equal(toolWideCursor.safeParse(bad).success, false);
  }
});

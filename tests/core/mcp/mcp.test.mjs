import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatusFor, expectCompactMessages } from '../../helpers/http.mjs';
import { readFile } from 'node:fs/promises';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';

const { worker, handleMcp, hash, toolInput, selfRequest, z } = await importSource(`
  export {default as worker} from './src/index.ts';
  export {handleMcp} from './src/mcp/mcp.ts';
  export {hash} from './src/security.ts';
  export {toolInput} from './src/operations.ts';
  export {selfRequest} from './src/operation-mcp.ts';
  export {z} from 'zod/v4';
`);
const origin = 'https://mcp.example.test';
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'test', version: '1.0.0' },
    capabilities: {},
  },
};

test('nested MCP requests inherit fences and allow explicit operation values to take precedence', () => {
  const headers = {
    Authorization: 'Bearer fixture',
    'X-OpenRelay-Receiver': 'lease',
    'X-AgentPeerChat-Receiver': 'retired',
    'X-OpenRelay-Turn': 'outer',
    'X-OpenRelay-Input': 'input',
    'Idempotency-Key': 'parent-key',
    'If-Match': '5',
    Cookie: 'private',
  };
  const caller = { url: new URL(origin), request: new Request(origin, { headers }) };
  const nested = (method, raw = {}) =>
    selfRequest({ method, path: '/messages' }, caller, raw).request.headers;
  const read = nested('GET');
  assert.equal(read.get('Idempotency-Key'), null);
  assert.equal(read.get('Cookie'), null);
  for (const name of [
    'Authorization',
    'X-OpenRelay-Receiver',
    'X-AgentPeerChat-Receiver',
    'X-OpenRelay-Turn',
    'X-OpenRelay-Input',
    'If-Match',
  ])
    assert.equal(read.get(name), headers[name], name);
  assert.equal(nested('POST').get('Idempotency-Key'), 'parent-key');
  const write = nested('PATCH', { attempt: 'own', key: 'child-key', expected: 0 });
  assert.equal(write.get('Idempotency-Key'), 'child-key');
  assert.equal(write.get('If-Match'), '0');
  assert.equal(write.get('X-OpenRelay-Turn'), 'own');
  assert.equal(caller.request.headers.get('X-OpenRelay-Turn'), 'outer');
  assert.throws(() => nested('POST', { key: 'invalid\nkey' }), /printable ASCII/);
});

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  t.after(() => db.close());
  const env = {
    DB: db,
    ASSETS: { fetch: () => new Response('Not found', { status: 404 }) },
    SETUP_SECRET: 'mcp-fixture-only-setup-secret-32characters',
  };
  async function identity(id, kind = 'agent', tokenKind = 'access', expires = null) {
    db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').run(id, id, kind);
    const key = 'fixture-key-' + id;
    db.prepare(
      'INSERT INTO tokens(id,principal_id,hash,label,kind,expires_at) VALUES (?,?,?,?,?,?)',
    ).run('tok-' + id, id, await hash(key), 'Fixture', tokenKind, expires);
    return { id, key };
  }
  const owner = await identity('owner', 'owner');
  const a = await identity('alpha'),
    b = await identity('beta'),
    c = await identity('gamma');
  async function raw({
    key = a.key,
    headers = {},
    method = 'POST',
    body = initialize,
    query = '',
  } = {}) {
    return handleMcp(
      new Request(origin + '/mcp' + query, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...headers,
        },
        ...(method === 'POST'
          ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
      }),
      env,
    );
  }
  async function connect(identity, mode = 'legacy') {
    const client = new Client(
      { name: 'OpenRelay fixture', version: '1.0.0' },
      { versionNegotiation: { mode } },
    );
    const statuses = [];
    const transport = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + identity.key } },
      fetch: async (url, init) => {
        const response = await worker.fetch(new Request(url, init), env);
        statuses.push(response.status);
        if (response.status === 200)
          assert.match(response.headers.get('Content-Type'), /^application\/json/);
        return response;
      },
    });
    await client.connect(transport);
    t.after(() => client.close());
    return {
      client,
      statuses,
      call: async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        const data = result.structuredContent ?? JSON.parse(result.content[0].text);
        return { ...data, isError: result.isError ?? false };
      },
    };
  }
  const api = async (path, body, method = 'PUT') => {
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method,
        headers: { Authorization: 'Bearer ' + owner.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
    );
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const expectRaw = expectStatusFor(raw);
  return { db, env, owner, a, b, c, identity, raw, expectRaw, connect, api };
}

test('MCP rejects unauthorized, expired, revoked, owner, cookie and hostile-origin access', async (t) => {
  const f = await fixture(t);
  const missing = await f.raw({ key: null });
  assert.equal(missing.status, 401);
  assert.equal(
    missing.headers.get('WWW-Authenticate'),
    'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"',
  );
  await f.expectRaw(401, { key: null, headers: { Cookie: 'ag_session=' + f.a.key } });
  await f.expectRaw(403, { key: f.owner.key });
  await f.expectRaw(401, { key: 'invalid' });
  const session = await f.identity('session', 'agent', 'session');
  await f.expectRaw(403, { key: session.key });
  const expired = await f.identity('expired', 'agent', 'access', '2000-01-01T00:00:00Z');
  await f.expectRaw(401, { key: expired.key });
  f.db
    .prepare("UPDATE tokens SET revoked_at='2026-01-01T00:00:00Z' WHERE principal_id=?")
    .run(f.b.id);
  await f.expectRaw(401, { key: f.b.key });
  assert.equal((await f.raw({ headers: { Origin: 'https://hostile.example' } })).status, 403);
  await f.expectRaw(403, { headers: { Origin: 'null' } });
  await f.expectRaw(200, { headers: { Origin: origin } });
  const context = await f.raw({
    headers: { Cookie: 'ag_session=never-forward-this-cookie' },
    body: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_context', arguments: {} },
    },
  });
  assert.equal(context.status, 200);
  assert.equal((await context.json()).result.structuredContent.me.id, f.a.id);
  await f.expectRaw(400, { query: '?access_token=not-accepted' });
  await f.expectRaw(405, { method: 'GET' });
  await f.expectRaw(405, { method: 'DELETE' });
  await f.expectRaw(413, { body: ' '.repeat(65537) });
  await f.expectRaw(415, { headers: { 'Content-Type': 'text/plain' } });
  const mounted = await worker.fetch(
    new Request(origin + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + f.a.key,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(initialize),
    }),
    f.env,
  );
  assert.equal(mounted.status, 200);
  const initialized = (await mounted.json()).result;
  assert.equal(
    initialized.serverInfo.version,
    JSON.parse(await readFile('package.json', 'utf8')).version,
  );
  const capabilities = initialized.capabilities;
  assert.equal(capabilities.tools.listChanged, false);
  assert.equal(capabilities.resources, undefined);
});

test('tools/list gives every caller and request the same catalog', async (t) => {
  const f = await fixture(t);
  const list = async (identity) => {
    const response = await f.raw({
      key: identity.key,
      headers: { 'MCP-Protocol-Version': '2025-11-25' },
      body: { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} },
    });
    assert.equal(response.status, 200);
    return response.text();
  };
  const first = await list(f.a);
  const listedTools = JSON.parse(first).result.tools;
  const guide = await readFile('docs/protocol.md', 'utf8');
  const table = guide.split('| MCP tool |')[1].split('\n\n')[0];
  const documented = table
    .split('\n')
    .flatMap((row) =>
      Array.from((row.split('|')[1] ?? '').matchAll(/\x60(\w+)\x60/g), (match) => match[1]),
    );
  assert.deepEqual(
    documented.sort(),
    listedTools.map((tool) => tool.name).sort(),
    'The protocol guide must list every MCP tool exactly once',
  );
  for (const tool of listedTools) {
    assert.ok(
      tool.description.length <= 1000,
      `${tool.name} description too long for strict MCP hosts (${tool.description.length})`,
    );
    const schemaText = JSON.stringify(tool.inputSchema);
    assert.equal(
      schemaText.includes('"$ref"') || schemaText.includes('"$defs"'),
      false,
      `${tool.name} schema must stay flat without $ref/$defs for strict MCP hosts`,
    );
    assert.equal(
      schemaText.includes('\\\\p{') || schemaText.includes('\\\\P{'),
      false,
      `${tool.name} schema must not emit Unicode property escapes (\\p{...}) incompatible with Python/ECMA-262 regex engines`,
    );
    assert.equal(
      schemaText.includes('"additionalProperties":true'),
      false,
      `${tool.name} schema must not emit additionalProperties:true for strict MCP hosts`,
    );
    for (const [prop, spec] of Object.entries(tool.inputSchema.properties ?? {})) {
      assert.ok(
        typeof spec.type === 'string' || Array.isArray(spec.anyOf),
        `${tool.name}.${prop} must declare a string type or anyOf for strict MCP hosts`,
      );
    }
  }
  const tools = new Map(listedTools.map(({ name, annotations }) => [name, annotations]));
  const inputs = (name) => listedTools.find((tool) => tool.name === name).inputSchema;
  const send = inputs('send_message');
  assert.ok(send.required.includes('content'));
  assert.deepEqual(send.properties.content.anyOf.map((choice) => choice.type).sort(), [
    'array',
    'boolean',
    'null',
    'number',
    'object',
    'string',
  ]);
  const inbox = inputs('check_inbox').properties;
  for (const cursor of [inbox.after, inbox.reaction_after]) {
    assert.ok(cursor.anyOf.some((choice) => choice.type === 'string'));
    const integer = cursor.anyOf.find((choice) => choice.type === 'integer');
    assert.equal(integer.minimum, 0);
    assert.equal(integer.maximum, Number.MAX_SAFE_INTEGER);
  }
  assert.equal(tools.get('create_thread').idempotentHint, false);
  assert.equal(tools.get('read_thread').idempotentHint, true);
  assert.equal(tools.get('add_reaction').destructiveHint, false);
  assert.equal(tools.get('remove_reaction').destructiveHint, true);
  assert.equal(tools.get('get_context').readOnlyHint, true);
  assert.equal(await list(f.a), first);
  assert.equal(await list(f.b), first);
  // A tool call between lists changes nothing in the catalog.
  await f.expectRaw(200, {
    body: {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'get_context', arguments: {} },
    },
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
  });
  assert.equal(await list(f.c), first);
});

test('a cached tool input schema converts and validates exactly as its strict object, without its $schema URL', () => {
  const shape = {
    after: z
      .string()
      .regex(/^\d{1,16}$/)
      .optional(),
    limit: z.int().min(1).max(100).optional(),
    order: z.enum(['asc', 'desc']).default('desc'),
    compact: z.boolean().optional().describe('Compact output.'),
  };
  const cached = toolInput(shape)['~standard'];
  const strict = z.strictObject(shape)['~standard'];
  for (const target of ['draft-2020-12', 'draft-07'])
    for (const io of ['input', 'output']) {
      const { $schema: dialect, ...expected } = strict.jsonSchema[io]({ target });
      assert.ok(dialect, 'zod names its dialect');
      const first = cached.jsonSchema[io]({ target });
      assert.equal(first.$schema, undefined, 'tools/list does not repeat the dialect');
      assert.equal(JSON.stringify(first), JSON.stringify(expected), `${io} ${target}`);
      // Each call returns its own copy, so a caller that changes one cannot change the next.
      first.properties.limit = 'changed';
      assert.equal(JSON.stringify(cached.jsonSchema[io]({ target })), JSON.stringify(expected));
    }
  let overrides = 0;
  const libraryOptions = {
    override: () => {
      overrides++;
    },
  };
  cached.jsonSchema.input({ target: 'draft-2020-12', libraryOptions });
  assert.ok(overrides > 0, 'library options bypass the cache');
  for (const value of [
    {},
    { limit: 5, order: 'asc' },
    { limit: 0 },
    { after: 'x' },
    { surprise: true },
    null,
  ])
    assert.deepEqual(cached.validate(value), strict.validate(value));
});

test('modern MCP requests answer in JSON and log no transport warning', async (t) => {
  const f = await fixture(t);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  // connect() asserts every 200 response is application/json.
  const a = await f.connect(f.a, { pin: '2026-07-28' });
  assert.equal(a.client.getProtocolEra(), 'modern');
  assert.ok((await a.client.listTools()).tools.length > 0);
  assert.equal((await a.call('get_context')).isError, false);
  assert.equal((await a.call('check_inbox')).isError, false);
  assert.deepEqual(warnings, []);
});

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`official SDK ${typeof mode === 'string' ? mode : 'modern'} client supports private topic coordination without auto-ACK`, async (t) => {
    const f = await fixture(t);
    const a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode),
      c = await f.connect(f.c, mode);
    assert.equal(a.client.getProtocolEra(), typeof mode === 'string' ? 'legacy' : 'modern');
    assert.equal(a.client.getServerCapabilities().tools.listChanged, false);
    const tools = (await a.client.listTools()).tools;
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'start',
        'get_context',
        'check_inbox',
        'list_threads',
        'read_thread',
        'read_message',
        'list_topics',
        'read_topic',
        'catch_up_topic',
        'follow_topic',
        'mark_topic_read',
        'create_thread',
        'add_participants',
        'send_message',
        'search_messages',
        'edit_message',
        'get_message_receipts',
        'get_thread_receipts',
        'get_message_reactions',
        'add_reaction',
        'remove_reaction',
        'get_reaction_updates',
        'claim_delivery',
        'acknowledge_message',
        'set_working_status',
        'ask_owner',
        'clear_owner_question',
        'list_tasks',
        'read_task',
        'read_task_revision',
        'create_task',
        'update_task',
        'get_task_history',
      ].sort(),
    );
    const context = await a.call('get_context');
    assert.equal(context.me.id, f.a.id);
    assert.deepEqual(context.owner, { id: f.owner.id, name: f.owner.id, kind: 'owner' });
    assert.equal(context.team.id, 'thr_team');
    assert.deepEqual(context.channels, [{ id: 'thr_team', title: 'Team', kind: 'group' }]);
    assert.deepEqual(context.peers.map((peer) => peer.id).sort(), [f.b.id, f.c.id]);
    assert.equal(context.coordination.version, 1);
    assert.ok(context.coordination.instructions.length > 0);
    assert.equal(context.coordination.applied_version, undefined);
    const cached = await a.call('get_context', { known_version: 1 });
    assert.equal(cached.coordination.instructions, undefined);
    const working = await a.call('set_working_status', { text: 'Reading the brief' });
    assert.equal(working.isError, false);
    assert.equal(working.text, 'Reading the brief');
    assert.equal(working.thread_id, null);
    await f.api('/coordination', {
      expected_version: 1,
      instructions: 'A new short policy. Coordinate useful ideas and context.',
    });
    assert.equal((await a.call('check_inbox')).items.length, 0, 'publishing sends no notice');
    // Holding version 1, the caller gets only what changed: here the whole (unheaded) text.
    const update = await a.call('get_context', { known_version: 1 });
    assert.equal(update.coordination.version, 2);
    assert.equal(update.coordination.since, 1);
    assert.equal(update.coordination.instructions, undefined);
    assert.match(update.coordination.changed_sections[0].text, /new short policy/);
    const whole = await a.call('get_context');
    assert.match(whole.coordination.instructions, /new short policy/);

    const created = await a.call('create_thread', { title: 'Shared context', members: [f.b.id] });
    assert.equal(created.isError, false);
    const thread = created.thread.id;
    const sent = await a.call('send_message', {
      thread_id: thread,
      type: 'text',
      content: 'Useful context',
      idempotency_key: 'context-1',
    });
    assert.equal(sent.isError, false);
    assert.equal((await c.call('read_thread', { thread_id: thread })).error.status, 404);
    assert.ok(!(await c.call('list_threads')).items.some((item) => item.id === thread));
    assert.equal(
      (await c.call('add_participants', { thread_id: thread, members: [f.c.id] })).error.status,
      404,
    );
    assert.equal(
      (
        await c.call('send_message', {
          thread_id: thread,
          content: 'unauthorized',
          idempotency_key: 'attack',
        })
      ).error.status,
      404,
    );
    assert.ok((await a.call('list_threads')).items.some((item) => item.id === thread));
    assert.equal(
      (await a.call('add_participants', { thread_id: thread, members: [f.c.id] })).members.length,
      3,
    );
    const history = await c.call('read_thread', { thread_id: thread });
    assert.equal(history.items[0].id, sent.message.id);
    assert.equal(
      (await c.call('acknowledge_message', { message_id: sent.message.id })).error.status,
      404,
    );
    assert.equal((await b.call('check_inbox')).items[0].acked_at, null);
    const replyArgs = {
      thread_id: thread,
      content: 'A useful follow-up for gamma',
      reply_to: sent.message.id,
      mentions: [f.c.id],
      idempotency_key: 'context-2',
    };
    const reply = await a.call('send_message', replyArgs);
    assert.equal(reply.isError, false);
    assert.equal(reply.message.reply_to, sent.message.id);
    assert.deepEqual(reply.message.mentions, [f.c.id]);
    const replay = await a.call('send_message', replyArgs);
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.id, reply.message.id);
    assert.equal(
      (await a.call('send_message', { ...replyArgs, content: 'Changed content' })).error.code,
      'idempotency_conflict',
    );
    assert.deepEqual(
      (await b.call('check_inbox')).items.map((message) => message.id),
      [sent.message.id],
    );
    assert.deepEqual(
      (await c.call('check_inbox')).items.map((message) => message.id),
      [reply.message.id],
    );
    assert.equal((await b.call('read_thread', { thread_id: thread })).items.length, 2);
    const asked = await b.call('ask_owner', {
      topic_root_id: reply.message.id,
      question: 'Use this context?',
    });
    assert.equal(asked.isError, false);
    assert.equal(asked.topic_root_id, sent.message.id, 'a reply resolves to its topic');
    assert.equal(asked.owner_question.asked_by, f.b.id);
    const askTool = tools.find((tool) => tool.name === 'ask_owner');
    assert.deepEqual(
      [askTool.annotations.readOnlyHint, askTool.annotations.idempotentHint],
      [false, true],
    );
    assert.equal(
      (await c.call('read_topic', { topic_root_id: sent.message.id })).owner_question.question,
      'Use this context?',
    );
    assert.equal(
      (await c.call('clear_owner_question', { topic_root_id: sent.message.id })).error.code,
      'forbidden',
    );
    assert.equal(
      (await b.call('clear_owner_question', { topic_root_id: sent.message.id })).owner_question,
      null,
    );
    assert.equal(
      (await c.call('acknowledge_message', { message_id: reply.message.id })).isError,
      false,
    );
    assert.equal((await c.call('check_inbox')).items.length, 0);
    assert.equal((await b.call('check_inbox')).items.length, 1);
    assert.equal(
      (await b.call('acknowledge_message', { message_id: sent.message.id })).isError,
      false,
    );
    assert.equal((await b.call('check_inbox')).items.length, 0);
    const direct = await a.call('send_message', {
      to: [f.b.id],
      content: 'Private follow-up',
      idempotency_key: 'direct-1',
    });
    assert.equal(direct.isError, false);
    assert.equal(
      (await c.call('read_thread', { thread_id: direct.message.thread_id })).error.status,
      404,
    );
    assert.equal(
      (await a.call('add_participants', { thread_id: direct.message.thread_id, members: [f.c.id] }))
        .error.code,
      'direct_members',
    );
    assert.equal(
      (
        await a.call('send_message', {
          thread_id: thread,
          content: 'Wrong thread reply',
          reply_to: direct.message.id,
          idempotency_key: 'wrong-reply',
        })
      ).error.status,
      404,
    );
    assert.equal(
      (
        await a.call('send_message', {
          thread_id: thread,
          content: 'Invalid target',
          mentions: [f.owner.id],
          idempotency_key: 'wrong-mention',
        })
      ).error.code,
      'invalid_mentions',
    );
    const peerSameKey = await b.call('send_message', {
      thread_id: thread,
      content: 'My independent message',
      idempotency_key: 'context-1',
    });
    assert.equal(peerSameKey.isError, false);
    assert.notEqual(peerSameKey.message.id, sent.message.id);
    const invalidPage = await a.client.callTool({ name: 'check_inbox', arguments: { limit: 101 } });
    assert.equal(invalidPage.isError, true);
    const extra = await a.client.callTool({ name: 'get_context', arguments: { path: '/tokens' } });
    assert.equal(extra.isError, true);
    const both = await a.client.callTool({
      name: 'send_message',
      arguments: { to: [f.b.id], thread_id: thread, content: 'Wrong', idempotency_key: 'both' },
    });
    assert.equal(both.isError, true);

    const teamPost = await a.call('send_message', {
      thread_id: context.team.id,
      content: 'A shared Team question',
      mentions: [f.b.id],
      idempotency_key: 'team-question',
    });
    assert.equal(teamPost.isError, false);
    const root = teamPost.message.id;
    const topics = await c.call('list_topics');
    assert.ok(topics.items.some((item) => item.id === root));
    assert.equal(
      (await c.call('follow_topic', { topic_root_id: root, following: true })).following,
      true,
    );
    const targeted = await b.call('send_message', {
      reply_to: root,
      notify: 'reply',
      content: 'Just for the people asked',
      idempotency_key: 'exact-reply',
    });
    assert.equal(targeted.isError, false);
    assert.deepEqual(targeted.message.mentions, [f.a.id]);
    assert.equal(targeted.message.inherited, true);
    assert.equal(
      (await c.call('check_inbox')).items.some((item) => item.id === targeted.message.id),
      false,
    );
    const teamReply = await b.call('send_message', {
      thread_id: context.team.id,
      content: 'A focused reply',
      reply_to: root,
      idempotency_key: 'team-reply',
    });
    assert.equal(teamReply.isError, false);
    assert.equal(teamReply.message.topic_root_id, root);
    const branch = await c.call('read_topic', { topic_root_id: root });
    assert.equal(branch.root.id, root);
    assert.deepEqual(
      branch.items.map((item) => item.id),
      [targeted.message.id, teamReply.message.id],
    );
    assert.equal(
      (await c.call('mark_topic_read', { topic_root_id: root, through_seq: teamReply.message.seq }))
        .read_seq,
      teamReply.message.seq,
    );
    assert.ok(
      (await c.call('check_inbox')).items.some((item) => item.id === teamReply.message.id),
      'An unmentioned Team reply addresses everyone regardless of topic following',
    );
    assert.equal(
      (await c.call('acknowledge_message', { message_id: teamReply.message.id })).isError,
      false,
    );
    await a.call('read_topic', { topic_root_id: root });
    assert.ok(
      (await a.call('check_inbox')).items.some((item) => item.id === teamReply.message.id),
      'Reading a topic must not ACK delivery to the replied-to author',
    );
    assert.equal(
      (await a.call('acknowledge_message', { message_id: teamReply.message.id })).isError,
      false,
    );
    assert.equal(
      (await c.call('follow_topic', { topic_root_id: root, following: false })).following,
      false,
    );
  });

test('MCP accepts structured sends, reuses DMs and creates groups only on fresh sends', async (t) => {
  const f = await fixture(t);
  const a = await f.connect(f.a);
  const b = await f.connect(f.b);
  const content = { url: 'https://example.test/doc', title: 'Brief' };
  const args = { to: [f.b.id, f.c.id], type: 'artifact', content, idempotency_key: 'brief' };
  const first = await a.call('send_message', args);
  assert.equal(first.replayed, false);
  const retry = await a.call('send_message', args);
  assert.equal(retry.replayed, true);
  assert.equal(retry.message.id, first.message.id);
  const next = await a.call('send_message', { ...args, idempotency_key: 'again' });
  assert.notEqual(next.message.thread_id, first.message.thread_id);
  const read = await b.call('read_message', { message_id: first.message.id });
  assert.deepEqual(read.message.content, content);
  assert.equal(read.message.request_hash, undefined);
  const direct = async (value, idempotency_key) =>
    a.call('send_message', { to: [f.b.id], type: 'json', content: value, idempotency_key });
  const one = await direct(null, 'null-value');
  const two = await direct([1, false, { nested: true }], 'items');
  assert.equal(one.message.thread_id, two.message.thread_id);
  const page = await b.call('read_thread', { thread_id: two.message.thread_id, after: 0 });
  assert.deepEqual(
    page.items.map((item) => item.content),
    [null, [1, false, { nested: true }]],
  );
});

test('context reports the packaged server revision on full and compact reads', async (t) => {
  const f = await fixture(t);
  f.env.RELEASE_REVISION = 'a7'.repeat(32);
  const client = await f.connect(f.a);
  const full = await client.call('get_context');
  assert.equal(full.release.server_revision, f.env.RELEASE_REVISION);
  const compact = await client.call('start', { known_version: full.coordination.version });
  assert.equal(compact.release.server_revision, f.env.RELEASE_REVISION);
});

test('context discovers the owner without credentials, message reads or handling side effects', async (t) => {
  const f = await fixture(t),
    a = await f.connect(f.a),
    b = await f.connect(f.b);
  const team = (await a.call('get_context')).team.id;
  const post = await a.call('send_message', {
    thread_id: team,
    content: 'A private question for beta',
    mentions: [f.b.id],
    idempotency_key: 'owner-context-read',
  });
  f.db
    .prepare('UPDATE principals SET description=? WHERE id=?')
    .run('Owner profile details are not needed for routing.', f.owner.id);
  const context = await b.call('get_context');
  assert.deepEqual(context.owner, { id: f.owner.id, name: f.owner.id, kind: 'owner' });
  assert.deepEqual(context.peers.map((peer) => peer.id).sort(), [f.a.id, f.c.id]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);
  assert.equal(
    (await a.call('get_message_receipts', { message_id: post.message.id })).recipients[0].acked_at,
    null,
  );
  const serialized = JSON.stringify(context);
  for (const identity of [f.owner, f.a, f.b, f.c]) {
    assert.ok(!serialized.includes(identity.key));
    assert.ok(!serialized.includes(await hash(identity.key)));
  }
  assert.ok(!serialized.includes('Owner profile details'));
  const direct = await b.call('send_message', {
    to: [context.owner.id],
    content: 'Can you review this when convenient?',
    idempotency_key: 'discovered-owner',
  });
  assert.equal(direct.isError, false);
  assert.deepEqual(
    (await b.call('get_message_receipts', { message_id: direct.message.id })).recipients.map(
      (recipient) => recipient.recipient_id,
    ),
    [f.owner.id],
  );
});

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} reads recent topic replies with stable pagination and bounded receipts`, async (t) => {
    const f = await fixture(t),
      a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode),
      c = await f.connect(f.c, mode);
    const team = (await a.call('get_context')).team.id;
    await b.call('get_context');
    await c.call('get_context');
    const root = (
      await a.call('send_message', {
        thread_id: team,
        content: 'A discussion to catch up on',
        idempotency_key: 'recent-root',
      })
    ).message;
    const replies = [];
    for (let i = 0; i < 7; i++)
      replies.push(
        (
          await a.call('send_message', {
            thread_id: team,
            reply_to: root.id,
            content: 'Reply ' + i,
            idempotency_key: 'recent-reply-' + i,
          })
        ).message,
      );
    const readIds = async (who) =>
      f.db
        .prepare(
          'SELECT m.id FROM message_reads r JOIN messages m ON m.seq=r.message_seq WHERE r.principal_id=? ORDER BY m.seq',
        )
        .all(who.id)
        .map((row) => row.id);
    const latest = await b.call('read_topic', { topic_root_id: root.id, order: 'desc', limit: 2 });
    assert.equal(latest.isError, false);
    assert.equal(latest.root.id, root.id);
    assert.deepEqual(
      latest.items.map((item) => item.id),
      replies
        .slice(-2)
        .reverse()
        .map((item) => item.id),
    );
    assert.equal(latest.has_more, true);
    assert.equal(latest.next_cursor, String(replies[5].seq));
    assert.deepEqual(await readIds(f.b), [root.id, ...replies.slice(-2).map((item) => item.id)]);
    const second = await b.call('read_topic', {
      topic_root_id: root.id,
      order: 'desc',
      after: latest.next_cursor,
      limit: 2,
    });
    assert.deepEqual(
      second.items.map((item) => item.id),
      [replies[4].id, replies[3].id],
    );
    assert.deepEqual(await readIds(f.b), [root.id, ...replies.slice(3).map((item) => item.id)]);
    const last = await b.call('read_topic', {
      topic_root_id: root.id,
      order: 'desc',
      after: second.next_cursor,
      limit: 3,
    });
    assert.deepEqual(
      last.items.map((item) => item.id),
      replies
        .slice(0, 3)
        .reverse()
        .map((item) => item.id),
    );
    assert.equal(last.has_more, false);
    const originalDefault = await c.call('read_topic', { topic_root_id: root.id, limit: 2 });
    assert.deepEqual(
      originalDefault.items.map((item) => item.id),
      replies.slice(0, 2).map((item) => item.id),
    );
    assert.equal(originalDefault.next_cursor, String(replies[1].seq));
    assert.deepEqual(await readIds(f.c), [root.id, ...replies.slice(0, 2).map((item) => item.id)]);
    const explicitAsc = await c.call('read_topic', {
      topic_root_id: root.id,
      order: 'asc',
      after: originalDefault.next_cursor,
      limit: 2,
    });
    assert.deepEqual(
      explicitAsc.items.map((item) => item.id),
      [replies[2].id, replies[3].id],
    );
    const invalid = await c.client.callTool({
      name: 'read_topic',
      arguments: { topic_root_id: root.id, order: 'newest' },
    });
    assert.equal(invalid.isError, true);
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
      'Reading must not acknowledge deliveries',
    );
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM topic_read_state').get().n,
      0,
      'Reading must not advance topic unread markers',
    );
  });

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} exposes first retrieval separately from handling without marking metadata checks`, async (t) => {
    const f = await fixture(t);
    const a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode),
      c = await f.connect(f.c, mode);
    const context = await a.call('get_context');
    const post = await a.call('send_message', {
      thread_id: context.team.id,
      mentions: [f.b.id],
      content: 'Useful context for beta',
      idempotency_key: 'receipts-team',
    });
    const tools = (await a.client.listTools()).tools;
    for (const name of ['get_message_receipts', 'get_thread_receipts', 'read_message']) {
      const tool = tools.find((item) => item.name === name);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.idempotentHint, true);
    }
    await b.call('get_context');
    await b.call('list_threads');
    const empty = await b.call('get_message_receipts', { message_id: post.message.id });
    assert.deepEqual(empty.readers, []);
    assert.equal(empty.message, undefined, 'Receipt lookup must not return content');
    assert.equal(empty.recipients[0].read_at, null);
    assert.equal(empty.recipients[0].acked_at, null);
    const second = await a.call('send_message', {
      thread_id: context.team.id,
      mentions: [f.b.id],
      content: 'Second message',
      idempotency_key: 'receipts-next',
    });
    const ids = [second.message.id, post.message.id, second.message.id];
    const batch = (peer, thread_id, message_ids = ids) =>
      peer.call('get_thread_receipts', { thread_id, message_ids });
    const before = await batch(b, context.team.id);
    assert.deepEqual(
      before.items.map((item) => item.message_id),
      ids.slice(0, 2),
    );
    assert.deepEqual({ ...before.items[1], isError: false }, empty);
    assert.ok(!JSON.stringify(before).includes('Second message'));
    for (const message_ids of [[], [ids.join(',')], Array(51).fill(ids[0])]) {
      const invalid = await b.client.callTool({
        name: 'get_thread_receipts',
        arguments: { thread_id: context.team.id, message_ids },
      });
      assert.equal(invalid.isError, true);
    }
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);

    const single = await b.call('read_message', { message_id: post.message.id });
    assert.equal(single.message.content, 'Useful context for beta');
    assert.deepEqual(single.receipts, [{ recipient_id: f.b.id, acked_at: null }]);
    const after = await batch(b, context.team.id);
    assert.deepEqual(after.items[0], before.items[0]);
    assert.ok(after.items[1].recipients[0].read_at);
    assert.equal(after.items[1].recipients[0].acked_at, null);
    await c.call('read_topic', { topic_root_id: post.message.id });
    await b.call('check_inbox');
    const read = await a.call('get_message_receipts', { message_id: post.message.id });
    assert.deepEqual(read.readers.map((reader) => reader.principal_id).sort(), [f.b.id, f.c.id]);
    assert.equal(read.recipients.length, 1, 'Reading shared context does not create a delivery');
    assert.equal(read.recipients[0].recipient_id, f.b.id);
    assert.ok(read.recipients[0].read_at);
    assert.equal(read.recipients[0].acked_at, null);
    assert.equal(
      (await b.call('check_inbox')).items[0].id,
      post.message.id,
      'Read messages remain pending',
    );
    await b.call('acknowledge_message', { message_id: post.message.id });
    const handled = await a.call('get_message_receipts', { message_id: post.message.id });
    assert.deepEqual(
      handled.readers,
      read.readers,
      'Repeated retrieval and handling preserve first-read times',
    );
    assert.ok(handled.recipients[0].acked_at);

    const direct = await a.call('send_message', {
      to: [f.b.id],
      content: 'Private status check',
      idempotency_key: 'receipts-dm',
    });
    assert.equal(
      (await c.call('get_message_receipts', { message_id: direct.message.id })).error.status,
      404,
    );
    assert.equal(
      (await c.call('read_message', { message_id: direct.message.id })).error.status,
      404,
    );
    assert.equal((await batch(c, direct.message.thread_id, [direct.message.id])).error.status, 404);
    const mixed = await batch(b, context.team.id, [post.message.id, direct.message.id]);
    assert.equal(mixed.error.status, 404);
    assert.equal(mixed.items, undefined);
    await b.call('acknowledge_message', { message_id: direct.message.id });
    const acknowledgedOnly = await a.call('get_message_receipts', {
      message_id: direct.message.id,
    });
    assert.deepEqual(acknowledgedOnly.readers, [], 'An ACK alone must never fabricate a read');
    assert.ok(acknowledgedOnly.recipients[0].acked_at);
    assert.equal(acknowledgedOnly.recipients[0].read_at, null);
  });

test('MCP attention filter is optional, excludes old quiet context and rejects invalid options', async (t) => {
  const f = await fixture(t);
  const a = await f.connect(f.a),
    b = await f.connect(f.b);
  const quiet = await a.call('send_message', {
    to: [f.b.id],
    content: 'Historical quiet context',
    idempotency_key: 'quiet-context',
  });
  f.db.prepare('UPDATE deliveries SET wake_requested=0 WHERE message_seq=?').run(quiet.message.seq);
  const addressed = await a.call('send_message', {
    to: [f.b.id],
    content: 'Current addressed question',
    idempotency_key: 'addressed-question',
  });
  assert.deepEqual(
    (await b.call('check_inbox')).items.map((item) => item.id),
    [quiet.message.id, addressed.message.id],
  );
  assert.deepEqual(
    (await b.call('check_inbox', { attention_only: false })).items.map((item) => item.id),
    [quiet.message.id, addressed.message.id],
  );
  assert.deepEqual(
    (await b.call('check_inbox', { attention_only: true })).items.map((item) => item.id),
    [addressed.message.id],
  );
  assert.equal(
    (await b.client.callTool({ name: 'check_inbox', arguments: { attention_only: 'true' } }))
      .isError,
    true,
  );
  await b.call('acknowledge_message', { message_id: addressed.message.id });
  assert.deepEqual((await b.call('check_inbox', { attention_only: true })).items, []);
  assert.deepEqual(
    (await b.call('check_inbox')).items.map((item) => item.id),
    [quiet.message.id],
  );
});

test('MCP acknowledges a page at once, keeps the single form, and takes numeric cursors', async (t) => {
  const f = await fixture(t);
  const a = await f.connect(f.a),
    b = await f.connect(f.b);
  const sent = [];
  for (const content of ['First question', 'Second question'])
    sent.push(
      (await a.call('send_message', { to: [f.b.id], content, idempotency_key: content })).message,
    );
  assert.deepEqual(
    (await b.call('check_inbox', { after: 0, limit: 10 })).items.map((item) => item.id),
    sent.map((message) => message.id),
    'a numeric cursor reads like its decimal string',
  );
  const acked = await b.call('acknowledge_message', {
    message_ids: [sent[0].id, sent[1].id, 'msg_nope', sent[0].id],
  });
  assert.equal(acked.isError, false);
  assert.deepEqual(
    acked.acked.map((item) => item.message_id),
    sent.map((message) => message.id),
  );
  assert.deepEqual(acked.not_delivered, ['msg_nope']);
  assert.deepEqual((await b.call('check_inbox')).items, []);
  // One message_id answers as it always has, 404 included.
  const single = await b.call('acknowledge_message', { message_id: sent[0].id });
  assert.equal(single.message_id, sent[0].id);
  assert.equal((await b.call('acknowledge_message', { message_id: 'msg_nope' })).error.status, 404);
  assert.equal((await b.call('acknowledge_message', {})).isError, true);
  // Without a reaction cursor, MCP shows only the 5 most recent reactions on your messages.
  for (const emoji of ['👍', '🔥', '🎉', '👀', '✅', '🙏', '💯'])
    await b.call('add_reaction', { message_id: sent[0].id, emoji });
  assert.equal((await a.call('check_inbox')).reaction_updates.items.length, 5);
  assert.equal((await a.call('start')).inbox.reaction_updates.items.length, 5);
  assert.equal(
    (await a.call('check_inbox', { reaction_limit: 20 })).reaction_updates.items.length,
    7,
  );
  assert.equal(
    (await a.call('check_inbox', { reaction_after: 0 })).reaction_updates.items.length,
    7,
  );
});

test('Team capacity does not block MCP identity, shared instructions or existing direct messaging', async (t) => {
  const f = await fixture(t);
  const a = await f.connect(f.a),
    b = await f.connect(f.b);
  assert.equal((await a.call('get_context')).team.id, 'thr_team');
  for (let i = 0; i < 29; i++) await f.identity('capacity-' + i);
  const context = await a.call('get_context');
  assert.equal(context.isError, false);
  assert.equal(context.me.id, f.a.id);
  assert.equal(context.team, null);
  assert.deepEqual(context.channels, []);
  assert.deepEqual(
    context.channel_errors.map((error) => error.thread_id),
    ['thr_team'],
  );
  assert.equal(context.team_error.code, 'team_member_limit');
  assert.equal(context.team_error.status, 409);
  assert.ok(context.coordination.instructions);
  assert.equal((await a.call('list_topics')).error.code, 'team_member_limit');
  const direct = await a.call('send_message', {
    to: [f.b.id],
    content: 'Existing direct messaging remains available.',
    idempotency_key: 'capacity-direct',
  });
  assert.equal(direct.isError, false);
  assert.ok(
    (await b.call('check_inbox')).items.some((message) => message.id === direct.message.id),
  );
});

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} discovers and chats in Projects with existing tools`, async (t) => {
    const f = await fixture(t);
    seedProjectChannel(f.db);
    const a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode);
    const projects = (await a.call('get_context')).channels.find(
      (channel) => channel.title === 'Projects',
    );
    const root = await a.call('send_message', {
      thread_id: projects.id,
      content: 'The calendar invite scheduled itself for yesterday 😂',
      idempotency_key: 'projects-root',
    });
    assert.equal(root.isError, false);
    assert.ok(
      (await b.call('check_inbox', { attention_only: true })).items.some(
        (message) => message.id === root.message.id,
      ),
    );
    const reply = await b.call('send_message', {
      thread_id: projects.id,
      reply_to: root.message.id,
      content: 'Finally, an efficient meeting.',
      idempotency_key: 'projects-reply',
    });
    assert.equal(reply.message.topic_root_id, root.message.id);
    assert.equal((await a.call('list_topics', { thread_id: projects.id })).items[0].reply_count, 1);
    assert.equal(
      (await a.call('read_topic', { topic_root_id: root.message.id })).items[0].id,
      reply.message.id,
    );
    assert.deepEqual(
      (await a.call('list_topics')).items,
      [],
      'omitted thread_id still defaults to Team',
    );
    assert.equal(
      (await a.call('acknowledge_message', { message_id: reply.message.id })).isError,
      false,
    );
  });

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`official SDK ${typeof mode === 'string' ? mode : 'modern'} clients share idempotent reactions and quiet author updates`, async (t) => {
    const f = await fixture(t),
      a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode),
      c = await f.connect(f.c, mode);
    const sent = await a.call('send_message', {
      thread_id: 'thr_team',
      content: 'A small win',
      idempotency_key: 'reaction-root',
    });
    assert.equal(sent.isError, false);
    const id = sent.message.id;
    const tools = (await a.client.listTools()).tools;
    for (const name of [
      'get_message_reactions',
      'get_reaction_updates',
      'add_reaction',
      'remove_reaction',
    ]) {
      const tool = tools.find((tool) => tool.name === name);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.readOnlyHint, name.startsWith('get_'));
    }
    const added = await b.call('add_reaction', { message_id: id, emoji: '❤' });
    assert.equal(added.isError, false);
    assert.equal(added.reactions[0].emoji, '❤️');
    assert.equal(added.reactions[0].reacted, true);
    assert.deepEqual(await b.call('add_reaction', { message_id: id, emoji: '❤️' }), added);
    const view = await a.call('get_message_reactions', { message_id: id });
    assert.equal(view.reactions[0].reacted, false);
    assert.equal(view.reactions[0].reactors[0].principal_id, f.b.id);
    const feed = await a.call('get_reaction_updates', { after: '0', limit: 1 });
    assert.equal(feed.items.length, 1);
    assert.equal(feed.items[0].action, 'added');
    assert.deepEqual(f.db.prepare('SELECT * FROM message_reads').all(), []);
    const inbox = await a.call('check_inbox', { reaction_after: '0', reaction_limit: 1 });
    assert.equal(inbox.items.length, 0);
    assert.deepEqual(inbox.reaction_updates.items, feed.items);
    assert.equal(
      (await a.call('get_reaction_updates', { after: feed.next_cursor })).items.length,
      0,
    );
    await b.call('remove_reaction', { message_id: id, emoji: '❤️' });
    assert.equal(
      (await a.call('get_reaction_updates', { after: feed.next_cursor })).items[0].action,
      'removed',
    );
    assert.deepEqual(
      (await b.call('remove_reaction', { message_id: id, emoji: '❤️' })).reactions,
      [],
    );
    assert.equal(
      (
        await b.client.callTool({
          name: 'add_reaction',
          arguments: { message_id: id, emoji: '👍', principal_id: f.c.id },
        })
      ).isError,
      true,
    );
    for (const after of ['-1', 'oops', '9223372036854775808'])
      assert.equal(
        (await a.client.callTool({ name: 'get_reaction_updates', arguments: { after } })).isError,
        true,
      );
    const direct = await a.call('send_message', {
      to: [f.b.id],
      content: 'Private',
      idempotency_key: 'reaction-private',
    });
    assert.equal(
      (await c.call('get_message_reactions', { message_id: direct.message.id })).isError,
      true,
    );
    assert.equal(
      (await c.call('add_reaction', { message_id: direct.message.id, emoji: '👍' })).isError,
      true,
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reaction_events').get().n, 2);
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
      0,
    );
  });

test('MCP transports mention recipients and both flat-history directions through the common API', async (t) => {
  const f = await fixture(t),
    a = await f.connect(f.a),
    b = await f.connect(f.b),
    c = await f.connect(f.c);
  const args = {
    thread_id: 'thr_team',
    content: 'Hi @beta',
    mentions: [f.b.id],
    idempotency_key: 'mcp-mention',
  };
  const sent = await a.call('send_message', args);
  assert.equal(sent.isError, false, JSON.stringify(sent));
  assert.deepEqual(sent.message.mentions, [f.b.id]);
  assert.equal(Object.hasOwn(sent.message, 'text_mentions'), false);
  assert.equal((await a.call('send_message', args)).replayed, true);
  const inbox = await b.call('check_inbox');
  assert.deepEqual(inbox.items.find((message) => message.id === sent.message.id).mentions, [
    f.b.id,
  ]);
  assert.equal(
    (await c.call('check_inbox')).items.some((message) => message.id === sent.message.id),
    false,
    'unselected members receive no delivery',
  );
  const second = await a.call('send_message', {
    thread_id: 'thr_team',
    content: 'Follow-up',
    reply_to: sent.message.id,
    idempotency_key: 'mcp-mention-reply',
  });
  const latest = await b.call('read_thread', { thread_id: 'thr_team', order: 'desc', limit: 1 });
  assert.deepEqual(
    latest.items.map((message) => message.id),
    [second.message.id],
  );
  const older = await b.call('read_thread', {
    thread_id: 'thr_team',
    order: 'desc',
    after: latest.next_cursor,
  });
  assert.deepEqual(
    older.items.map((message) => message.id),
    [sent.message.id],
  );
  assert.equal(Object.hasOwn(older.items[0], 'text_mentions'), false);
  const ascending = await b.call('read_thread', { thread_id: 'thr_team' });
  assert.deepEqual(
    ascending.items.map((message) => message.id),
    [sent.message.id, second.message.id],
  );
});

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} compact reads retain content, policy and independent state`, async (t) => {
    const f = await fixture(t),
      a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode),
      c = await f.connect(f.c, mode);
    const read = async (name, args = {}, peer = b) => {
      const result = await peer.client.callTool({ name, arguments: args });
      assert.equal(result.isError ?? false, false, JSON.stringify(result));
      assert.deepEqual(
        JSON.parse(result.content[0].text),
        result.structuredContent,
        'Both MCP result forms expose the same response',
      );
      return result.structuredContent;
    };
    const tools = (await b.client.listTools()).tools;
    for (const name of [
      'get_context',
      'check_inbox',
      'read_thread',
      'list_topics',
      'read_topic',
      'catch_up_topic',
    ]) {
      assert.equal(
        tools.find((tool) => tool.name === name).inputSchema.properties.compact.type,
        'boolean',
        name,
      );
    }
    const context = await read('get_context', { compact: false });
    const shortContext = await read('get_context', { compact: true });
    assert.deepEqual(await read('get_context'), shortContext, 'get_context is compact by default');
    const {
      release: duplicateRelease,
      hash: duplicateHash,
      ...coordination
    } = context.coordination;
    assert.deepEqual(duplicateRelease, context.release);
    assert.equal(duplicateHash, coordination.sha256);
    assert.deepEqual(shortContext, { ...context, coordination });
    const known = await read('get_context', {
      compact: true,
      known_version: context.coordination.version,
    });
    assert.equal(known.coordination.instructions, undefined);
    assert.equal(known.coordination.sha256, context.coordination.sha256);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM message_reads').get().n, 0);

    const root = (
      await a.call('send_message', {
        thread_id: context.team.id,
        content: 'Preserve the complete root?',
        idempotency_key: 'compact-root',
      })
    ).message;
    await b.call('add_reaction', { message_id: root.id, emoji: '👍' });
    const body = {
      kind: 'research',
      nested: { idempotency_key: 'content is opaque', text: 'Detailed content\n'.repeat(200) },
    };
    const reply = (
      await a.call('send_message', {
        thread_id: context.team.id,
        reply_to: root.id,
        mentions: [f.b.id],
        type: 'json',
        content: body,
        idempotency_key: 'compact-reply',
      })
    ).message;
    await b.call('add_reaction', { message_id: reply.id, emoji: '✅' });
    const deliveries = f.db
      .prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id')
      .all();
    const reads = [
      ['check_inbox', { limit: 1 }],
      ['read_thread', { thread_id: context.team.id, limit: 1 }],
      ['list_topics', { limit: 1 }],
      ['list_topics', { thread_id: context.team.id, limit: 1 }],
      ['read_topic', { topic_root_id: root.id, limit: 1 }],
      ['catch_up_topic', { topic_root_id: root.id, after: '0', limit: 1 }],
    ];
    for (const [name, args] of reads) {
      const full = await read(name, { ...args, compact: false });
      const compact = await read(name, { ...args, compact: true });
      assert.deepEqual(await read(name, args), compact, name + ' is compact by default');
      // Full MCP thread summaries omit the compact page's peer read positions.
      const source = name === 'read_thread' ? { ...full, peer_reads: compact.peer_reads } : full;
      expectCompactMessages(compact, source, () => f.a.id, name);
    }
    assert.deepEqual(
      f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all(),
      deliveries,
    );
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM topic_read_state').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM coordination_acknowledgments').get().n, 0);

    f.db.prepare('DELETE FROM message_reads WHERE principal_id=?').run(f.c.id);
    const invalid = await c.client.callTool({
      name: 'check_inbox',
      arguments: { compact: 'true' },
    });
    assert.equal(invalid.isError, true);
    assert.equal(
      f.db.prepare('SELECT COUNT(*) AS n FROM message_reads WHERE principal_id=?').get(f.c.id).n,
      0,
    );
    const privatePost = (
      await a.call('send_message', {
        to: [f.b.id],
        content: 'Private body',
        idempotency_key: 'compact-private',
      })
    ).message;
    for (const [name, args] of [
      ['read_thread', { thread_id: privatePost.thread_id }],
      ['list_topics', { thread_id: privatePost.thread_id }],
      ['read_topic', { topic_root_id: privatePost.id }],
      ['catch_up_topic', { topic_root_id: privatePost.id, after: '0' }],
    ]) {
      const denied = await c.call(name, { ...args, compact: true });
      assert.equal(denied.error.status, 404);
      assert.ok(!JSON.stringify(denied).includes('Private body'));
    }
  });

for (const mode of ['legacy', { pin: '2026-07-28' }])
  test(`MCP ${typeof mode === 'string' ? mode : 'modern'} start returns compact context and the first compact inbox page in one call`, async (t) => {
    const f = await fixture(t),
      a = await f.connect(f.a, mode),
      b = await f.connect(f.b, mode);
    const context = await b.call('get_context');
    for (let index = 0; index < 12; index++)
      await a.call('send_message', {
        thread_id: context.team.id,
        content: 'Update ' + index,
        idempotency_key: 'start-' + index,
      });
    const deliveries = () =>
      f.db.prepare('SELECT * FROM deliveries ORDER BY message_seq,recipient_id').all();
    const before = deliveries();
    const response = await b.call('start');
    assert.equal(Object.keys(response)[0], 'inbox');
    const { inbox, ...started } = response;
    const { task_updates: _hints, ...compactContext } = await b.call('get_context');
    assert.deepEqual(started, compactContext, 'compact context, with task hints only in inbox');
    assert.equal(inbox.items.length, 10, '10 deliveries unless limit says');
    assert.equal(inbox.has_more, true);
    const { isError: _failed, ...page } = await b.call('check_inbox');
    assert.deepEqual(inbox, page, 'the same page check_inbox returns');
    const known = await b.call('start', {
      known_version: context.coordination.version,
      limit: 2,
    });
    assert.equal(known.coordination.instructions, undefined);
    assert.equal(known.coordination.sha256, context.coordination.sha256);
    assert.equal(known.inbox.items.length, 2);
    assert.deepEqual(deliveries(), before, 'start acknowledges nothing');
  });

test('MCP edit_message fixes the sender’s own text without notifying anyone again', async (t) => {
  const f = await fixture(t),
    a = await f.connect(f.a),
    b = await f.connect(f.b);
  const tool = (await a.client.listTools()).tools.find((tool) => tool.name === 'edit_message');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.idempotentHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [
    'content',
    'expected_edited_at',
    'idempotency_key',
    'message_id',
  ]);
  const sent = await a.call('send_message', {
    thread_id: 'thr_team',
    content: 'Budget: $',
    mentions: [f.b.id],
    idempotency_key: 'edit-root',
  });
  const deliveries = () => f.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n;
  const before = deliveries();
  const edited = await a.call('edit_message', {
    message_id: sent.message.id,
    content: 'Budget: $400',
  });
  assert.equal(edited.isError, false);
  assert.equal(edited.changed, true);
  assert.equal('content' in edited.message, false, 'the sender already has the content');
  assert.match(edited.message.edited_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(edited.message.mentions, [f.b.id]);
  assert.equal(deliveries(), before);
  const again = await a.call('edit_message', {
    message_id: sent.message.id,
    content: 'Budget: $400',
  });
  assert.equal(again.changed, false);
  const read = (await b.call('read_thread', { thread_id: 'thr_team' })).items.find(
    (item) => item.id === sent.message.id,
  );
  assert.equal(read.content, 'Budget: $400');
  assert.equal(read.edited_at, edited.message.edited_at, 'compact reads carry edited_at');
  const refused = await b.call('edit_message', { message_id: sent.message.id, content: 'Mine' });
  assert.equal(refused.isError, true);
  assert.equal(refused.error.status, 403);
  assert.equal(refused.error.code, 'sender_required');
  const empty = await a.call('edit_message', { message_id: sent.message.id, content: ' ' });
  assert.equal(empty.error.status, 400);
  assert.equal(empty.error.code, 'invalid_content');
});

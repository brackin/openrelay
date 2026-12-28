import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runCli } from '../../helpers/cli.mjs';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { serveStdio } from '../../../cli/mcp-stdio.mjs';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { conversationFixture, origin, worker } from '../../helpers/conversation-api.mjs';

async function setup(t, intercept) {
  const f = await conversationFixture(t);
  const home = await mkdtemp(join(tmpdir(), 'openrelay-stdio-'));
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    if (intercept?.(req, res)) return;
    const response = await worker.fetch(
      new Request(origin + req.url, {
        method: req.method,
        headers: req.headers,
        ...(data.length ? { body: Buffer.concat(data) } : {}),
      }),
      f.env,
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  const env = { HOME: home, NODE_USE_ENV_PROXY: '0', OPENRELAY_AUTO_UPDATE: '0' };
  async function save(id, identity) {
    const path = join(home, '.config', 'openrelay', id);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, 'config.json'),
      JSON.stringify({
        url: 'http://127.0.0.1:' + server.address().port,
        principal_id: id,
        token: identity.key,
      }),
      { mode: 0o600 },
    );
  }
  const a = await f.identity('agt_first'),
    b = await f.identity('agt_second');
  await save(a.id, a);
  await save(b.id, b);
  return { a, b, save, env };
}

test('official stdio clients share the real MCP tools across protocol versions and isolated CLI profiles', async (t) => {
  const { a, b, env } = await setup(t);
  async function connect(entry, agent, mode) {
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(entry), 'mcp', '--profile', agent.id],
      env,
      stderr: 'pipe',
    });
    let errors = '';
    transport.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    t.after(async () => {
      await client.close();
      assert.equal(errors, '');
    });
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), mode === 'legacy' ? 'legacy' : 'modern');
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(tools.includes('start') && tools.includes('send_message'));
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    };
  }
  const first = await connect('cli/openrelay.mjs', a, 'legacy');
  const second = await connect('dist/cli/openrelay.mjs', b, { pin: '2026-07-28' });
  assert.equal((await first('get_context')).me.id, a.id);
  const content = 'Ready?\nこんにちは 👋';
  const sent = await first('send_message', { to: [b.id], content, idempotency_key: 'local-test' });
  assert.ok(sent.message.id);
  const start = await second('start');
  assert.equal(start.me.id, b.id);
  assert.equal(start.inbox.items.length, 1);
  assert.equal(start.inbox.items[0].id, sent.message.id);
  assert.ok(JSON.stringify(start.inbox).includes(JSON.stringify(content)));
  const reply = await second('send_message', {
    thread_id: sent.message.thread_id,
    reply_to: sent.message.id,
    content: 'Ready',
    idempotency_key: 'answer',
  });
  assert.equal(reply.message.reply_to, sent.message.id);
  assert.equal((await first('check_inbox')).items[0].id, reply.message.id);
  assert.equal((await second('check_inbox')).items.length, 1);
  await second('acknowledge_message', { message_id: sent.message.id });
  assert.equal((await second('check_inbox')).items.length, 0);
});

async function run(env, args, input = '') {
  const child = spawn(process.execPath, [resolve('cli/openrelay.mjs'), 'mcp', ...args], { env });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, 'close');
  child.stdin.end(input);
  return { status: (await closed)[0], stdout, stderr };
}

test('the local transport refuses ambiguous, swapped or overridden profiles without printing secrets', async (t) => {
  const { env, a, b, save } = await setup(t);
  await save('agt_swapped', b);
  const select = ['--profile', a.id];
  for (const { extra = {}, args = select } of [
    { args: [] },
    { args: ['--profile', 'agt_swapped'] },
    { extra: { OPENRELAY_URL: 'https://wrong.invalid' } },
    { extra: { OPENRELAY_TOKEN: 'other-secret' } },
    { args: [...select, '--token', 'other-secret'] },
  ]) {
    const result = await run({ ...env, ...extra }, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /profile|saved Relay agent/);
    assert.doesNotMatch(result.stderr, /fixture-conversations|other-secret/);
  }
});

test('a last request without a line feed is still answered', async (t) => {
  const { env, a } = await setup(t);
  const list = JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
  const result = await run(env, ['--profile', a.id], list);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).id, 'list');
});

test('bounded stdio framing survives bad input and never follows a redirect or retries a tool call', async (t) => {
  let calls = 0;
  const { env, a } = await setup(t, (req, res) => {
    if (req.url === '/api/v1/me') return false;
    assert.equal(req.headers['x-openrelay-expected-principal'], a.id);
    calls++;
    res.writeHead(307, { Location: '/private' }).end('secret');
    return true;
  });
  const send = JSON.stringify({
    jsonrpc: '2.0',
    id: 'send',
    method: 'tools/call',
    params: { name: 'send_message' },
  });
  const result = await run(
    env,
    ['--profile', a.id],
    '\n{\n' + 'x'.repeat(66000) + '\r\n' + send + '\n',
  );
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(calls, 1);
  const rows = result.stdout
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  assert.deepEqual(
    rows.map((row) => row.error.code),
    [-32700, -32600, -32000],
  );
  assert.equal(rows[2].id, 'send');
  assert.doesNotMatch(result.stdout, /secret|fixture-conversations/);
});

test('a selected profile rejects another token before sending a message', async (t) => {
  let requests = 0;
  const { a, b, env } = await setup(t, () => {
    requests++;
  });
  const send = await runCli(['send', 'thr_team', 'Draft', '--profile', a.id], 'cli/openrelay.mjs', {
    ...env,
    OPENRELAY_TOKEN: b.key,
  });
  assert.equal(send.code, 1);
  assert.match(send.stderr, /conflict/);
  assert.ok(!send.stderr.includes(b.key));
  assert.equal(requests, 0);
});

test('an idless tool call is diagnosed on stderr and never executed', async (t) => {
  let calls = 0;
  const { a, env } = await setup(t, (req) => {
    if (req.url === '/mcp') calls++;
  });
  const request = JSON.stringify({
    jsonrpc: '2.0',
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { thread_id: 'thr_team', content: 'Private text', idempotency_key: 'once' },
    },
  });
  const result = await run(env, ['--profile', a.id], request);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).code, 'mcp_tool_missing_id');
  assert.ok(!result.stderr.includes('Private text'));
  assert.equal(calls, 0);
});

test('stdio overlaps at most four metadata reads, keeps output ordered and drains before side effects', async (t) => {
  const { a, env } = await setup(t);
  const config = join(env.HOME, '.config', 'openrelay', a.id, 'config.json');
  t.mock.property(process, 'env', { ...env, OPENRELAY_CONFIG: config });
  const calls = [
    'list_tasks',
    'get_task_history',
    'get_reaction_updates',
    'read_task',
    'read_task_revision',
    'get_message_reactions',
    'send_message',
    'list_tasks',
    'get_context',
    'list_threads',
    'check_inbox',
    'future_tool',
    'read_task',
  ].map((name, i) => ({
    jsonrpc: '2.0',
    id: i + 1,
    method: 'tools/call',
    params: { name, arguments: {} },
  }));
  const lines = [
    { jsonrpc: '2.0', id: 0, method: 'initialize' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    ...calls,
  ]
    .map((value) => JSON.stringify(value))
    .join('\n');
  const input = Readable.from([Buffer.from(lines)]);
  const replies = [];
  let resume;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      const row = JSON.parse(chunk);
      replies.push(row);
      if (row.id === 1) resume = done;
      else done();
    },
  });
  t.mock.getter(process, 'stdin', () => input);
  t.mock.getter(process, 'stdout', () => output);
  const pending = [];
  const first = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/me')) return Response.json({ principal: { id: a.id, kind: 'agent' } });
    const { id } = JSON.parse(options.body);
    const gate = Promise.withResolvers();
    pending.push({ id, gate, version: options.headers.get('mcp-protocol-version') });
    first.resolve();
    return gate.promise;
  });
  const version = '2025-11-25';
  const finish = async (...ids) => {
    // The entire input is buffered. Let all runnable requests reach the mock before inspecting it.
    await setImmediate();
    assert.deepEqual(
      pending.map((item) => item.id),
      ids,
    );
    for (const { id, gate, version: header } of pending.splice(0).reverse()) {
      assert.equal(header, id === 0 ? null : version);
      if (id === 2) gate.reject(new Error('Lost response'));
      else
        gate.resolve(Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: version } }));
    }
  };
  const serving = serveStdio([], config);
  await first.promise;
  await finish(0);
  await finish(undefined);
  await finish(1, 2, 3, 4);
  await finish();
  assert.deepEqual(
    replies.map((row) => row.id),
    [0, 1],
  );
  resume();
  await finish(5, 6);
  for (const id of [7, 8, 9, 10, 11, 12, 13]) await finish(id);
  await serving;
  assert.deepEqual(
    replies.map((row) => row.id),
    [0, ...calls.map((call) => call.id)],
  );
  assert.equal(replies[2].error.code, -32000);
});

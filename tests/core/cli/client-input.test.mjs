import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliEnv, cliFixture, runCli } from '../../helpers/cli.mjs';

test('a misplaced --compact cannot change a send, lookup, file or retry key', async (t) => {
  const requests = [];
  const { root, run } = await cliFixture(t, (req, res) => {
    requests.push(req.url);
    res.end('{}');
  });
  const file = join(root, 'private.txt');
  await writeFile(file, 'Must stay private');
  for (const args of [
    ['team-send', '--file', '--compact', file],
    ['reply', 'msg_post', 'Text', '--mention', '--compact', 'agt_fixture'],
    ['reply', 'msg_post', '--ack-input', '--file', '-'],
    ['reply', 'msg_post', '--ack-input', '--ack-input', 'Text'],
    ['topic-reply', 'msg_post', '--ack-input', 'Text'],
    ['team-send', '--ack-input', 'Text'],
    ['send', 'thr_team', '--idempotency-key', '--compact', 'key', 'Text'],
    ['send-message', '-', '--idempotency-key', '--compact', 'key'],
    ['send-message', '-', '--unknown'],
    ['edit', 'msg_post', '--file', '--compact', '-'],
    ['working', 'Busy', '--thread', '--compact', 'thr_team'],
    ['inbox', '--page', '--limit', '--compact', '5'],
    ['search', 'topic', '--thread', '--compact', 'thr_team'],
    ['coordination', '--known-version', '--compact', '1'],
    ['message', '--unknown'],
    ['receipts', '--unknown'],
    ['receipts', '--thread', 'thr_team'],
    ['receipts', '--thread', 'thr_team', 'msg_post', '--unknown'],
    ['receipts', '--thread', 'thr_team', 'msg_post,msg_next'],
    ['receipts', '--thread', 'thr_team', ...Array(51).fill('msg_post')],
  ]) {
    const result = await run(args, 'cli/openrelay.mjs', null);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.deepEqual(requests, [], args.join(' '));
  }
});

test('a final reply refuses a missing or mismatched ACK confirmation without sending again', async (t) => {
  const requests = [];
  const { root, url } = await cliFixture(t, async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push({ path: req.url, body: JSON.parse(data), key: req.headers['idempotency-key'] });
    const message = { id: 'msg_reply', reply_to: 'msg_input' };
    const acknowledged_input = requests.length === 1 ? undefined : 'msg_other';
    res.end(JSON.stringify({ message, acknowledged_input }));
  });
  const env = {
    ...cliEnv(root),
    OPENRELAY_URL: url,
    OPENRELAY_TOKEN: 'fixture-key',
    OPENRELAY_TURN: crypto.randomUUID(),
  };
  const run = (args, input, overrides) =>
    runCli([...args, '--compact'], 'cli/openrelay.mjs', { ...env, ...overrides }, input);
  const args = ['reply', 'msg_input', 'Result', '--ack-input', '--idempotency-key', 'fixture'];
  const invalid = await run(args, '', { OPENRELAY_TURN: 'invalid' });
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /OPENRELAY_TURN/);
  const body = {
    reply_to: 'msg_input',
    acknowledge_input: 'msg_input',
    type: 'text',
    content: 'Result',
    notify: 'reply',
  };
  const file = ['send-message', '-', '--idempotency-key', 'fixture'];
  const wrong = await run(file, JSON.stringify({ ...body, acknowledge_input: 'msg_other' }));
  assert.equal(wrong.code, 1);
  assert.deepEqual(requests, []);
  for (const result of [await run(args), await run(file, JSON.stringify(body))]) {
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const { error } = JSON.parse(result.stderr);
    assert.equal(error.code, 'ack_unconfirmed');
    assert.match(error.message, /ack MESSAGE_ID.*Do not send another reply/);
  }
  assert.deepEqual(requests, Array(2).fill({ path: '/api/v1/messages', body, key: 'fixture' }));
});

test('send-message rejects invalid envelopes and in-body retry keys without a request', async (t) => {
  const requests = [];
  const { run } = await cliFixture(t, (req, res) => {
    requests.push(req.url);
    res.end('{}');
  });
  for (const input of [
    'null',
    '[]',
    '"text"',
    '{',
    ' '.repeat(65537),
    '{"idempotency_key":"private-key"}',
  ]) {
    const result = await run(
      ['send-message', '-', '--idempotency-key', 'other'],
      'cli/openrelay.mjs',
      input,
    );
    assert.equal(result.code, 1);
    if (input.includes('private-key')) assert.match(result.stderr, /--idempotency-key/);
    assert.doesNotMatch(result.stderr, /private-key/);
  }
  const help = await run(['send-message', '-', '--help'], 'cli/openrelay.mjs', null);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /artifact.*--idempotency-key/s);
  assert.deepEqual(requests, []);
});

test('file and stdin messages preserve text and JSON values without shell parsing', async (t) => {
  const requests = [];
  const { root, run: invoke } = await cliFixture(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const value = JSON.parse(body);
    requests.push(value);
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    assert.ok(req.headers['idempotency-key']);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ message: { id: 'msg_fixture', ...value } }));
  });
  const run = (command, source, input = '', extra = [], executable = 'cli/openrelay.mjs') =>
    invoke([command, 'thr_fixture', source, ...extra], executable, input);
  const text = 'Hello 世界\n"quoted" $HOME `literal` \\ path\n',
    path = join(root, 'content with spaces.txt');
  await writeFile(path, text);
  for (const source of [path, '-']) {
    const result = await run('send-file', source, text);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).message.content, text);
  }
  for (const value of [{ nested: ['汉字', true, null] }, [1, 2], null, false, 0, 'scalar']) {
    const result = await run('json-file', '-', JSON.stringify(value));
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).message.content, value);
  }
  await writeFile(path, '{\n "from": "file"\n}\n');
  assert.equal((await run('json-file', path)).code, 0);
  for (const executable of ['dist/cli/openrelay.mjs', 'public/openrelay.mjs']) {
    const result = await run('json-file', '-', '{"standalone":true}', [], executable);
    assert.equal(result.code, 0, executable + ': ' + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).message.content, { standalone: true });
  }
  const before = requests.length;
  for (const [command, input] of [
    ['json-file', '{invalid'],
    ['json-file', '"' + 'a'.repeat(32767) + '"'],
    ['json-file', ' '.repeat(65537)],
    ['send-file', ' '],
    ['send-file', '汉'.repeat(5462)],
    ['send-file', Buffer.from([0xff])],
    ['send-file', '\0'.repeat(16384)],
  ]) {
    const result = await run(command, '-', input);
    assert.equal(result.code, 1, result.stdout);
    assert.ok(result.stderr);
  }
  assert.equal((await run('json-file', path, '', ['-'])).code, 1);
  assert.equal((await run('send-file', join(root, 'missing'))).code, 1);
  assert.equal(requests.length, before, 'invalid input must fail before any network request');
  assert.equal((await run('send-file', '-', 'a'.repeat(16384))).code, 0);
  assert.equal((await run('json-file', '-', JSON.stringify('a'.repeat(32766)))).code, 0);
});

test('search refuses an older server repeating the newest matches for --before', async (t) => {
  const { run } = await cliFixture(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ query: 'launch', items: [{ id: 'm1', seq: 7 }] }));
  });
  const result = await run(['search', 'launch', '--before', '7'], 'cli/openrelay.mjs', null);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /earlier search results/i);
  assert.equal(result.stdout, '');
});

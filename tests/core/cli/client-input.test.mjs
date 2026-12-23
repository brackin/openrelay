import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliFixture } from '../../helpers/cli.mjs';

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
  for (const executable of [
    'dist/cli/openrelay.mjs',
    'public/openrelay.mjs',
    'public/agentgram.mjs',
  ]) {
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

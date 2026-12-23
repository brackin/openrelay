import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliFixture, cliEnv, runCli } from '../../helpers/cli.mjs';

const token = 'agt_synthetic_private_agent_key',
  thread = 'thr_fixture_chat';

test('web returns the instance address without credentials or API calls', async (t) => {
  const calls = [];
  const { root, url: base } = await cliFixture(t, (req, res) => {
    calls.push(req.url);
    res.writeHead(404).end();
  });
  const config = join(root, 'profile.json');
  const url = base + '/nested/chat';
  const env = { ...cliEnv(root), OPENRELAY_CONFIG: config };
  const cli = 'cli/openrelay.mjs';
  await writeFile(config, JSON.stringify({ url, token }), { mode: 0o600 });
  for (const entry of [cli, 'dist/cli/openrelay.mjs']) {
    const r = await runCli(['web', thread], entry, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).url, url + '/#thread=' + thread);
    assert.ok(!r.stdout.includes(token));
  }
  let r = await runCli(['web'], cli, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).url, url + '/');
  assert.deepEqual(
    JSON.parse(await readFile(config, 'utf8')),
    { url, token },
    'opening the browser preserves the paired identity',
  );
  for (const bad of [
    'http://example.invalid',
    'https://user:pass@example.invalid',
    'https://example.invalid/?key=bad',
    'https://example.invalid/#key=bad',
  ]) {
    r = await runCli(['web'], cli, { ...env, OPENRELAY_URL: bad });
    assert.equal(r.code, 1, bad);
  }
  for (const args of [
    ['web', '--login'],
    ['web', '--plain'],
    ['web', 'https://evil.invalid'],
    ['web', thread, thread],
  ]) {
    r = await runCli(args, cli, env);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, /Use web \[THREAD_ID\]/);
  }
  await writeFile(config, JSON.stringify({ url }), { mode: 0o600 });
  r = await runCli(['web'], cli, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).url, url + '/', 'no saved key is needed for an address');
  assert.deepEqual(calls, [], 'an address needs no API call');
});

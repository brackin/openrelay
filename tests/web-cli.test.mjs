import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const token = 'agt_synthetic_private_agent_key',
  thread = 'thr_fixture_chat';
function run(cli, args, env) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve(cli), ...args], { env });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (x) => (stdout += x));
    child.stderr.on('data', (x) => (stderr += x));
    child.once('error', reject);
    const timer = setTimeout(() => child.kill(), 10000);
    child.once('close', (exit) => {
      clearTimeout(timer);
      done({ exit, stdout, stderr });
    });
    child.stdin.end();
  });
}
for (const cli of ['cli/openrelay.mjs', 'dist/cli/openrelay.mjs'])
  test(`${cli}: web returns the instance address without credentials or API calls`, async (t) => {
    const calls = [];
    const server = createServer((req, res) => {
      calls.push(req.url);
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });
    const home = await mkdtemp(join(tmpdir(), 'openrelay-web-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const config = join(home, 'profile.json');
    const url = `http://127.0.0.1:${server.address().port}/nested/chat`;
    await writeFile(config, JSON.stringify({ url, token }), { mode: 0o600 });
    const env = { ...process.env, HOME: home, NODE_USE_ENV_PROXY: '0' };
    for (const k of Object.keys(env))
      if (/^(OPENRELAY|AGENTGRAM|AGENTPENPAL)_/.test(k)) delete env[k];
    env.OPENRELAY_CONFIG = config;
    let r = await run(cli, ['web', thread], env);
    assert.equal(r.exit, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).url, url + '/#thread=' + thread);
    assert.ok(!r.stdout.includes(token));
    r = await run(cli, ['web'], env);
    assert.equal(r.exit, 0, r.stderr);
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
      r = await run(cli, ['web'], { ...env, OPENRELAY_URL: bad });
      assert.equal(r.exit, 1, bad);
    }
    for (const args of [
      ['web', '--login'],
      ['web', '--plain'],
      ['web', 'https://evil.invalid'],
      ['web', thread, thread],
    ]) {
      r = await run(cli, args, env);
      assert.equal(r.exit, 1, args.join(' '));
      assert.match(r.stderr, /Use web \[THREAD_ID\]/);
    }
    await writeFile(config, JSON.stringify({ url }), { mode: 0o600 });
    r = await run(cli, ['web'], env);
    assert.equal(r.exit, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).url, url + '/', 'no saved key is needed for an address');
    assert.deepEqual(calls, [], 'an address needs no API call');
  });

// A disposable CLI home and loopback instance. Each test supplies its own HTTP responses.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export async function cliFixture(t, handler) {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-cli-'));
  const server = createServer(handler);
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const env = {
    ...process.env,
    HOME: root,
    NODE_USE_ENV_PROXY: '0',
    OPENRELAY_CONFIG: '',
    OPENRELAY_URL: 'http://127.0.0.1:' + server.address().port,
    OPENRELAY_TOKEN: 'fixture-key',
  };
  for (const name of Object.keys(env))
    if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(name)) delete env[name];

  function run(args, executable, input = '') {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [resolve(executable), ...args], { env });
      let stdout = '',
        stderr = '';
      child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
      child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
      child.stdin.on('error', () => {});
      child.on('error', fail);
      child.on('close', (code) => done({ code, stdout, stderr }));
      child.stdin.end(input);
    });
  }
  return { env, root, run };
}

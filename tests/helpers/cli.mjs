// A disposable CLI home and loopback instance. Each test supplies its own HTTP responses.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { tempDirectory } from './temp-directory.mjs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Use the same clients for message and wake interoperability checks.
export const currentClient = resolve('dist/cli/openrelay.mjs');
export const previousClient = resolve('tests/fixtures/cli-0.1.29-conversations.2');
export const clients = [
  { name: 'current bundled client', path: currentClient },
  {
    name: 'previous deployed 0.1.29-conversations.2 client',
    path: resolve(previousClient, 'client.mjs'),
  },
];
if (process.env.OPENRELAY_LEGACY_CLI)
  clients.push({
    name: 'previously deployed client',
    path: resolve(process.env.OPENRELAY_LEGACY_CLI),
  });

export function cliEnv(root) {
  const env = { ...process.env, HOME: root, NODE_USE_ENV_PROXY: '0' };
  for (const name of Object.keys(env))
    if (/^(OPENRELAY|AGENTPEERCHAT|AGENTGRAM|AGENTPENPAL)_/.test(name)) delete env[name];
  return env;
}

// A non-zero exit is a CLI result. A signal, timeout or spawn error is a test failure.
export async function runExecutable(file, args, env, input = '', cwd) {
  const pending = execute(file, args, {
    env,
    cwd,
    timeout: input === null ? 4000 : 120000,
    maxBuffer: 2 * 1024 * 1024,
  });
  pending.child.stdin.on('error', () => {});
  // A null input deliberately leaves stdin open to catch unwanted reads.
  if (input !== null) pending.child.stdin.end(input);
  try {
    return { code: 0, ...(await pending) };
  } catch (error) {
    if (error.killed || error.signal || typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

export const runCli = (args, executable, env, input, cwd) =>
  runExecutable(process.execPath, [resolve(executable), ...args], env, input, cwd);

export async function installCli(prefix, env, archive = 'openrelay-cli.tgz') {
  const result = await runExecutable(
    'npm',
    [
      'install',
      '--global',
      '--prefix',
      prefix,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--offline',
      resolve('dist', archive),
    ],
    env,
  );
  assert.equal(result.code, 0, result.stderr);
}

export async function serveCli(t, handler) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

export async function cliFixture(t, handler) {
  const root = await tempDirectory(t, 'openrelay-cli-');
  const url = await serveCli(t, handler);
  const env = {
    ...cliEnv(root),
    OPENRELAY_CONFIG: '',
    OPENRELAY_URL: url,
    OPENRELAY_TOKEN: 'fixture-key',
  };
  const run = (args, executable, input) => runCli(args, executable, env, input);
  return { root, run, url };
}

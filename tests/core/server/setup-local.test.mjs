import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { checkWorkspace } from '../../../scripts/smoke-workspace.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

async function setup(t) {
  const cwd = await tempDirectory(t, 'openrelay-setup-');
  return {
    cwd,
    file: join(cwd, '.dev.vars'),
    run: () => promisify(execFile)(process.execPath, [resolve('scripts/setup-local.mjs')], { cwd }),
  };
}

test('first setup creates a private secret once without printing it', async (t) => {
  const { file, run } = await setup(t);
  const logs = await Promise.all([run(), run()]);
  const contents = await readFile(file, 'utf8');
  assert.match(contents, /^SETUP_SECRET=[a-f0-9]{64}\n$/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal(logs.filter(({ stdout }) => stdout.includes('Created')).length, 1);
  const secret = contents.trim().split('=')[1];
  for (const { stdout, stderr } of logs) assert.ok(!(stdout + stderr).includes(secret));
});

test('setup preserves the complete existing configuration', async (t) => {
  const { file, run } = await setup(t);
  const config = 'PORT=3001\nSETUP_SECRET=existing-disposable-test-secret\n';
  await writeFile(file, config);
  const { stdout, stderr } = await run();
  assert.equal(await readFile(file, 'utf8'), config);
  assert.doesNotMatch(stdout + stderr, /existing-disposable/);
});

test('a directory is not a usable environment file', async (t) => {
  const { file, run } = await setup(t);
  await mkdir(file);
  await assert.rejects(run());
});

test('local launch checks the installation and preserves an invalid configuration without exposing it', async (t) => {
  const { cwd } = await setup(t);
  const root = join(cwd, 'New workspace');
  const start = join(root, 'server/start.mjs');
  for (const folder of ['server', 'scripts', 'dist/server'])
    await mkdir(join(root, folder), { recursive: true });
  await copyFile('server/start.mjs', start);
  await copyFile('scripts/setup-local.mjs', join(root, 'scripts/setup-local.mjs'));
  const launch = () =>
    promisify(execFile)(process.execPath, [start, '--local'], {
      cwd,
      env: { PATH: process.env.PATH },
    });
  await assert.rejects(launch(), { stderr: /Server build missing/ });
  const file = join(root, '.dev.vars');
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await writeFile(join(root, 'dist/server/worker.mjs'), 'throw Error("Should not load")');
  const config = 'SETUP_SECRET=short-sentinel\n';
  await writeFile(file, config);
  await assert.rejects(launch(), (error) => {
    assert.match(error.stderr, /Check SETUP_SECRET/);
    assert.doesNotMatch(error.stdout + error.stderr, /short-sentinel/);
    return true;
  });
  assert.equal(await readFile(file, 'utf8'), config);
  await assert.rejects(stat(join(cwd, '.dev.vars')), { code: 'ENOENT' });
});

test('OPENRELAY_ENV_FILE writes a private secret in a nested directory and works with --local', async (t) => {
  const { cwd } = await setup(t);
  const envFile = join(cwd, 'nested', 'data', '.dev.vars');
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [resolve('scripts/setup-local.mjs')],
    { cwd, env: { PATH: process.env.PATH, OPENRELAY_ENV_FILE: envFile } },
  );
  const contents = await readFile(envFile, 'utf8');
  assert.match(contents, /^SETUP_SECRET=[a-f0-9]{64}\n$/);
  if (process.platform !== 'win32') assert.equal((await stat(envFile)).mode & 0o077, 0);
  const secret = contents.trim().split('=')[1];
  assert.ok(!(stdout + stderr).includes(secret));

  const root = join(cwd, 'workspace');
  for (const folder of ['server', 'scripts', 'dist/server'])
    await mkdir(join(root, folder), { recursive: true });
  await copyFile('server/start.mjs', join(root, 'server/start.mjs'));
  await copyFile('scripts/setup-local.mjs', join(root, 'scripts/setup-local.mjs'));
  await writeFile(join(root, 'dist/server/worker.mjs'), 'throw Error("Worker reached")');
  await writeFile(envFile, 'SETUP_SECRET=too-short\n');
  await assert.rejects(
    promisify(execFile)(process.execPath, [join(root, 'server/start.mjs'), '--local'], {
      cwd,
      env: { PATH: process.env.PATH, OPENRELAY_ENV_FILE: 'nested/data/.dev.vars' },
    }),
    (error) => {
      assert.match(error.stderr, /Check SETUP_SECRET/);
      assert.doesNotMatch(error.stdout + error.stderr, /too-short/);
      return true;
    },
  );
});

test('ensure-server is a no-op when dist/server/worker.mjs already exists', async (t) => {
  const { cwd } = await setup(t);
  await mkdir(join(cwd, 'dist/server'), { recursive: true });
  await writeFile(join(cwd, 'dist/server/worker.mjs'), '// built\n');
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [resolve('scripts/build/ensure-server.mjs')],
    { cwd },
  );
  assert.equal(stdout + stderr, '');
});

test('Docker packaging keeps a non-root runtime, healthcheck and safe loopback Compose defaults', async () => {
  const dockerfile = await readFile('Dockerfile', 'utf8');
  const dockerignore = await readFile('.dockerignore', 'utf8');
  const compose = await readFile('docker-compose.yml', 'utf8');
  assert.match(dockerfile, /^FROM node:24-slim AS builder/m);
  assert.match(dockerfile, /^FROM node:24-slim AS runtime-base$/m);
  assert.match(
    dockerfile,
    /^FROM runtime-base AS verified\nADD --chown=node:node openrelay-server\.tar\.gz \.\/$/m,
  );
  assert.match(dockerfile, /^FROM runtime-base AS runtime\nCOPY --from=builder /m);
  assert.ok(
    dockerfile.lastIndexOf('FROM ') === dockerfile.indexOf('FROM runtime-base AS runtime\n'),
  );
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.doesNotMatch(dockerfile, /COPY --from=builder.*node_modules/);
  assert.match(dockerfile, /^CMD \["node", "server\/start\.mjs"\]$/m);
  assert.match(dockerignore, /^\.dev\.vars$/m);
  assert.match(dockerignore, /^node_modules$/m);
  for (const pattern of ['.npmrc', '*.pem', '*.key', '*.p12', '*.pfx'])
    assert.ok(dockerignore.split('\n').includes('**/' + pattern), pattern);
  assert.match(compose, /127\.0\.0\.1:\$\{PORT:-3000\}:3000/);
  // The advertised origin follows a custom host port.
  assert.match(compose, /OPENRELAY_PUBLIC_URL:-http:\/\/127\.0\.0\.1:\$\{PORT:-3000\}\}/);
  assert.match(compose, /OPENRELAY_ENV_FILE:\s*\/data\/\.dev\.vars/);
  assert.match(compose, /openrelay-data:\/data/);
});

test('startup preserves the original workspace and respects an explicit database path', async (t) => {
  const { cwd } = await setup(t);
  const server = resolve('server/start.mjs');
  const secret = 'disposable-setup-key-for-database-selection';
  const old = join(cwd, 'data/agentgram.sqlite');
  const fresh = join(cwd, 'data/openrelay.sqlite');
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const base = 'http://127.0.0.1:' + port + '/api/v1';
  const env = { PATH: process.env.PATH, PORT: String(port), SETUP_SECRET: secret };
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  let owner;
  async function boot(overrides, initialize = false) {
    const child = spawn(process.execPath, [server], { cwd, env: { ...env, ...overrides } });
    const closed = once(child, 'close');
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        closed.then(() => assert.fail('Server exited during startup')),
      ]);
      const { initialized } = await (await fetch(base + '/status')).json();
      if (initialize || initialized) {
        owner = await checkWorkspace(new URL(base).origin, pkg, initialize ? secret : owner);
      }
      return initialized;
    } finally {
      child.kill();
      await closed;
    }
  }
  await assert.rejects(
    promisify(execFile)(process.execPath, [server], {
      cwd,
      env: { ...env, AGENTPEERCHAT_DATABASE: old },
    }),
    { stderr: /Rename AGENTPEERCHAT_DATABASE to OPENRELAY_DATABASE/ },
  );
  assert.equal(await boot({}, true), false);
  assert.ok(owner.access_key, 'first boot issued a reusable key');
  await rename(fresh, old);
  assert.equal(await boot({}), true);
  await assert.rejects(stat(fresh), { code: 'ENOENT' });
  assert.equal(await boot({ OPENRELAY_DATABASE: fresh }), false);
  assert.equal(await boot({}), true, 'an existing legacy database takes priority when both exist');
});

test('source builds notice changed inputs and missing browser outputs without Git', async (t) => {
  const { cwd } = await setup(t);
  for (const path of ['src', 'public/assets', 'dist/server'])
    await mkdir(join(cwd, path), { recursive: true });
  for (const path of ['src/index.ts', 'public/assets/example.js', 'dist/server/worker.mjs'])
    await writeFile(join(cwd, path), 'original');
  const fingerprint = new URL('../../../scripts/build/fingerprint.mjs', import.meta.url);
  const stamp = async () =>
    promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {fingerprint,stamp} from '${fingerprint}';import {writeFileSync} from 'node:fs';writeFileSync(stamp,fingerprint())`,
      ],
      { cwd },
    );
  const npm = join(cwd, 'npm.mjs');
  await writeFile(npm, "console.log(process.argv.slice(2).join(' '))");
  const check = async () =>
    (
      await promisify(execFile)(process.execPath, [resolve('scripts/build/ensure-server.mjs')], {
        cwd,
        env: { ...process.env, npm_execpath: npm },
      })
    ).stdout;
  await stamp();
  assert.equal(await check(), '');
  await writeFile(join(cwd, 'src/index.ts'), 'changed');
  assert.match(await check(), /run build:server/);
  await stamp();
  await rename(join(cwd, 'public/assets/example.js'), join(cwd, 'removed'));
  assert.match(await check(), /run build:server/);
});

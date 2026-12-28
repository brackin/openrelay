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

const exec = promisify(execFile);
const workspace = (t) => tempDirectory(t, 'openrelay-setup-');
const setup = (cwd, file) =>
  exec(process.execPath, [resolve('scripts/setup-local.mjs')], {
    cwd,
    env: { PATH: process.env.PATH, OPENRELAY_ENV_FILE: file },
  });

test('concurrent setup creates one private secret and later runs preserve the complete configuration', async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, '.dev.vars');
  const logs = await Promise.all([setup(cwd), setup(cwd)]);
  const contents = await readFile(file, 'utf8');
  assert.match(contents, /^SETUP_SECRET=[a-f0-9]{64}\n$/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal(logs.filter(({ stdout }) => stdout.includes('Created')).length, 1);
  const config = 'PORT=3001\n' + contents;
  await writeFile(file, config);
  logs.push(await setup(cwd));
  assert.equal(await readFile(file, 'utf8'), config);
  const secret = contents.trim().split('=')[1];
  for (const { stdout, stderr } of logs) assert.ok(!(stdout + stderr).includes(secret));
});

test('a directory is not a usable environment file', async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, '.dev.vars'));
  await assert.rejects(setup(cwd));
});

test('local launch checks the build and respects the default and custom environment files', async (t) => {
  const cwd = await workspace(t);
  const root = join(cwd, 'New workspace');
  const start = join(root, 'server/start.mjs');
  for (const folder of ['server', 'scripts', 'dist/server'])
    await mkdir(join(root, folder), { recursive: true });
  await copyFile('server/start.mjs', start);
  await copyFile('scripts/setup-local.mjs', join(root, 'scripts/setup-local.mjs'));
  const launch = (file) =>
    exec(process.execPath, [start, '--local'], {
      cwd,
      env: { PATH: process.env.PATH, OPENRELAY_ENV_FILE: file },
    });
  await assert.rejects(launch(), { stderr: /Server build missing/ });
  const file = join(root, '.dev.vars');
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await writeFile(join(root, 'dist/server/worker.mjs'), 'throw Error("Should not load")');
  const rejectInvalid = async (target, override) => {
    const config = 'SETUP_SECRET=short-sentinel\n';
    await writeFile(target, config);
    await assert.rejects(launch(override), (error) => {
      assert.match(error.stderr, /Check SETUP_SECRET/);
      assert.doesNotMatch(error.stdout + error.stderr, /short-sentinel/);
      return true;
    });
    assert.equal(await readFile(target, 'utf8'), config);
  };
  await rejectInvalid(file);
  await assert.rejects(stat(join(cwd, '.dev.vars')), { code: 'ENOENT' });

  // A relative override resolves from the launch directory. A valid default
  // would reach the worker instead of reporting the bad custom secret.
  await writeFile(file, 'SETUP_SECRET=valid-default-fixture-long-enough\n');
  const relative = 'nested/data/.dev.vars';
  const envFile = join(cwd, relative);
  const { stdout, stderr } = await setup(cwd, envFile);
  const contents = await readFile(envFile, 'utf8');
  assert.match(contents, /^SETUP_SECRET=[a-f0-9]{64}\n$/);
  if (process.platform !== 'win32') assert.equal((await stat(envFile)).mode & 0o077, 0);
  assert.ok(!(stdout + stderr).includes(contents.trim().split('=')[1]));
  await rejectInvalid(envFile, relative);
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
  const cwd = await workspace(t);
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
    exec(process.execPath, [server], {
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

test('ensure-server skips packaged builds and detects changed source or missing browser outputs without Git', async (t) => {
  const cwd = await workspace(t);
  for (const path of ['src', 'public/assets', 'dist/server'])
    await mkdir(join(cwd, path), { recursive: true });
  for (const path of ['public/assets/example.js', 'dist/server/worker.mjs'])
    await writeFile(join(cwd, path), 'original');
  const fingerprint = new URL('../../../scripts/build/fingerprint.mjs', import.meta.url);
  const stamp = async () =>
    exec(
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
      await exec(process.execPath, [resolve('scripts/build/ensure-server.mjs')], {
        cwd,
        env: { ...process.env, npm_execpath: npm },
      })
    ).stdout;
  assert.equal(await check(), '', 'a packaged worker lacks both source and a build stamp');
  await writeFile(join(cwd, 'src/index.ts'), 'original');
  await stamp();
  assert.equal(await check(), '');
  await writeFile(join(cwd, 'src/index.ts'), 'changed');
  assert.match(await check(), /run build:server/);
  await stamp();
  await rename(join(cwd, 'public/assets/example.js'), join(cwd, 'removed'));
  assert.match(await check(), /run build:server/);
});

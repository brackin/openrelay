import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'openrelay-setup-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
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

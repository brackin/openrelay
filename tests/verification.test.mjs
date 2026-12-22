import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

test(
  'verification replaces old success before work starts and records a failing phase',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'openrelay-verification-'));
    const result = join(root, 'test-results/verification-core.json');
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'test-results'));
    await copyFile('scripts/verify.mjs', join(root, 'scripts/verify.mjs'));
    await writeFile(
      result,
      JSON.stringify({
        status: 'passed',
        started_at: '2000-01-01T00:00:00.000Z',
        finished_at: '2000-01-01T00:01:00.000Z',
      }),
    );
    // Hold the first subprocess at an observable boundary; no builds or app files are touched.
    const npm = join(root, 'mock-npm.mjs');
    await writeFile(
      npm,
      `import { writeFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
await writeFile('build-started', 'ready');
while (!await stat('release-build').catch(() => null)) await delay(10);
process.exitCode = 23;\n`,
    );
    const child = spawn(process.execPath, [join(root, 'scripts/verify.mjs'), '--scope', 'core'], {
      env: { ...process.env, npm_execpath: npm },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    const finished = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    t.after(async () => {
      await writeFile(join(root, 'release-build'), 'continue');
      await finished;
      await rm(root, { recursive: true, force: true });
    });
    const deadline = Date.now() + 5000;
    while (!(await stat(join(root, 'build-started')).catch(() => null))) {
      assert.ok(Date.now() < deadline, 'verification subprocess did not start: ' + output);
      await delay(10);
    }
    const running = JSON.parse(await readFile(result, 'utf8'));
    assert.equal(running.status, 'running');
    assert.equal(running.scope, 'core');
    assert.notEqual(running.started_at, '2000-01-01T00:00:00.000Z');
    assert.equal(running.finished_at, undefined);
    assert.deepEqual(
      running.phases.map(({ name, status }) => ({ name, status })),
      [{ name: 'lint', status: 'running' }],
    );
    await writeFile(join(root, 'release-build'), 'continue');
    assert.equal(await finished, 1, output);
    const failed = JSON.parse(await readFile(result, 'utf8'));
    assert.equal(failed.status, 'failed');
    assert.equal(failed.phases.length, 1);
    assert.equal(failed.phases[0].status, 'failed');
    assert.ok(failed.phases[0].duration_ms >= 0);
    assert.ok(Date.parse(failed.finished_at) >= Date.parse(failed.started_at));
  },
);

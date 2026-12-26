import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

test('the batch benchmark reports the loaded SQLite version when Node metadata differs', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { version } = db.prepare('SELECT sqlite_version() AS version').get();
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `Object.defineProperty(process.versions, 'sqlite', { value: 'build-only' });
     await import('./tests/performance/batch-ack.mjs');`,
    ],
    { encoding: 'utf8' },
  );
  assert.ok(output.split('\n')[0].includes(version), output);
});

test(
  'linked worktrees wait for a benchmark and resume when its process is interrupted',
  { skip: process.platform === 'win32', timeout: 15000 },
  async (t) => {
    const root = await tempDirectory(t, 'openrelay-benchmark-');
    const git = (...args) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root });
    git('init', '--quiet', '--template=');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.test',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'fixture',
    );
    git('worktree', 'add', '--quiet', '--detach', 'other');

    function run(cwd, script) {
      const child = spawn('python3', [resolve('scripts/benchmark.py'), '-e', script], { cwd });
      t.after(() => child.kill());
      const closed = once(child, 'close');
      const output = (stream) => Promise.race([once(stream, 'data'), closed]);
      return { child, closed, stdout: output(child.stdout), stderr: output(child.stderr) };
    }

    const first = run(root, 'process.stdin.resume(); console.log("ready")');
    assert.equal(String((await first.stdout)[0]).trim(), 'ready');
    const next = run(resolve(root, 'other'), 'console.log("resumed"); process.exitCode = 23');
    assert.match(String((await next.stderr)[0]), /Waiting for another OpenRelay benchmark/);
    first.child.kill('SIGKILL');
    assert.equal(String((await next.stdout)[0]).trim(), 'resumed');
    assert.deepEqual(await next.closed, [23, null]);
  },
);

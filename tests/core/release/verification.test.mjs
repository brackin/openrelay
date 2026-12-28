import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

test(
  'verification replaces old success before work starts and records a failing phase',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'openrelay-verification-'));
    const result = join(root, 'test-results/verification-core.json');
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'test-results'));
    await copyFile('scripts/verify.mjs', join(root, 'scripts/verify.mjs'));
    await mkdir(join(root, 'scripts/build'));
    await copyFile('scripts/build/fingerprint.mjs', join(root, 'scripts/build/fingerprint.mjs'));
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
    assert.equal(running.node, process.version);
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

test('release-only inputs invalidate verification without forcing a server rebuild', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = new URL('../../../scripts/build/fingerprint.mjs', import.meta.url);
  const hashes = async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { fingerprint } from '${source}'; console.log(fingerprint(), fingerprint(true))`,
      ],
      { cwd: root },
    );
    return stdout.trim().split(' ');
  };
  const [emptyBuild, emptyVerification] = await hashes();
  await writeFile(join(root, 'README.md'), 'Updated source package instructions');
  let [build, verified] = await hashes();
  assert.notEqual(build, emptyBuild, 'npm pack includes README.md in the served source archive');
  assert.notEqual(verified, emptyVerification);
  for (const file of [
    'examples/shared/relay-agent.mjs',
    'CONTRIBUTING.md',
    'THIRD_PARTY_NOTICES.txt',
    '.nvmrc',
    '.oxlintrc.json',
    '.oxfmtrc.json',
    '.github/workflows/release.yml',
    'deploy/google/smoke-test.mjs',
    'Dockerfile',
    '.dockerignore',
    'docker-compose.yml',
    'dist/openrelay-cli.tgz',
    'dist/openrelay-source.tgz',
    'dist/cli/client.mjs',
  ]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), 'changed');
    const [currentBuild, currentVerification] = await hashes();
    assert.equal(currentBuild, build);
    assert.notEqual(currentVerification, verified, file);
    verified = currentVerification;
  }
});

test('verification shards cover nested files once without claiming the full suite', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-shards-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  await copyFile('scripts/verify.mjs', join(root, 'scripts/verify.mjs'));
  await mkdir(join(root, 'scripts/build'));
  await copyFile('scripts/build/fingerprint.mjs', join(root, 'scripts/build/fingerprint.mjs'));
  const npm = join(root, 'mock-npm.mjs');
  await writeFile(npm, '');
  const env = { ...process.env, npm_execpath: npm };
  delete env.NODE_TEST_CONTEXT;
  const verify = (...args) =>
    execFileAsync(process.execPath, ['scripts/verify.mjs', ...args], { cwd: root, env });

  await assert.rejects(verify('--scope', 'browser'), /No test files/);
  const reportPath = join(root, 'test-results/verification-browser.json');
  assert.equal(JSON.parse(await readFile(reportPath, 'utf8')).status, 'failed');
  await rm(reportPath);

  const files = ['a', 'b', 'nested/c', 'nested/d', 'nested/e'];
  await mkdir(join(root, 'tests/browser/nested'), { recursive: true });
  for (const file of files) {
    await writeFile(
      join(root, 'tests/browser', file + '.test.mjs'),
      `import { appendFileSync } from 'node:fs'; appendFileSync('ran', '${file}\\n');`,
    );
  }
  await assert.rejects(verify('--scope', 'browser', '--shard', '6/6'), /No test files/);
  for (const index of [1, 2]) {
    await verify('--scope', 'browser', '--shard', index + '/2');
    const report = JSON.parse(
      await readFile(join(root, 'test-results', `verification-browser-${index}-of-2.json`), 'utf8'),
    );
    assert.equal(report.status, 'passed');
    assert.equal(report.shard, index + '/2');
  }
  assert.deepEqual((await readFile(join(root, 'ran'), 'utf8')).trim().split('\n').sort(), files);
  await assert.rejects(stat(reportPath), { code: 'ENOENT' });
  for (const [scope, shard] of [
    ['core', '0/2'],
    ['browser', '3/2'],
    ['all', '1/2'],
  ]) {
    await assert.rejects(verify('--scope', scope, '--shard', shard), { code: 2 });
  }
});

test('asset inspection uses staged bytes, including paths containing tabs and newlines', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-staged-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileAsync('git', args, { cwd: root });
  const check = () =>
    execFileAsync(process.execPath, [resolve('scripts/check-repository-assets.mjs')], {
      cwd: root,
    });
  await git('init', '-q');
  const path = join(root, 'unusual\tfile\nname.html');
  await writeFile(path, '<video src="data:video/mp4,example">');
  await git('add', '.');
  await writeFile(path, 'safe');
  await assert.rejects(check(), /embedded video/);
  await git('add', '.');
  await writeFile(path, 'x'.repeat(1024 * 1024 + 1));
  assert.match((await check()).stdout, /Checked 1 staged/);
  await git('add', '.');
  await assert.rejects(check(), /exceeds the 1 MiB limit/);
});

test('migration history only grows at the end, including staged changes and merge results', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-migrations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileAsync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: root },
    );
  const check = () =>
    execFileAsync(process.execPath, [resolve('scripts/check-migrations.mjs')], { cwd: root });
  await git('init', '-q', '-b', 'main');
  await mkdir(join(root, 'migrations'));
  const stage = async (name, sql = 'SELECT 1;') => {
    await writeFile(join(root, 'migrations', name), sql);
    await git('add', 'migrations');
  };
  await stage('0001_initial.sql');
  await stage('0003_later.sql');
  await git('commit', '-qm', 'Initial migrations');
  await stage('0004_ok.sql');
  assert.match((await check()).stdout, /3 migrations/);
  for (const invalid of ['0001_initial.sql', '0002_inserted.sql', '0003_dup.sql', '5_short.sql']) {
    await stage(invalid, 'SELECT 2;');
    await assert.rejects(check(), /append-only/);
    await git('restore', '--staged', '--worktree', 'migrations');
  }
  await git('mv', 'migrations/0003_later.sql', 'migrations/0005_renamed.sql');
  await assert.rejects(check(), /append-only/);
  await git('restore', '--staged', '--worktree', 'migrations');
  await git('switch', '-qc', 'feature');
  await stage('0001_initial.sql', 'SELECT 2;');
  await git('commit', '-qm', 'Edited an applied migration');
  await git('switch', '-q', 'main');
  await git('merge', '--no-ff', '-qm', 'Merge fixture', 'feature');
  await assert.rejects(check(), /append-only.*0001_initial/);
});

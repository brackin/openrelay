import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

test('changes to starter code and operator docs invalidate verification without forcing a server rebuild', async (t) => {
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
  await mkdir(join(root, 'examples/shared'), { recursive: true });
  let [build, verified] = await hashes();
  for (const file of ['examples/shared/relay-agent.mjs', 'README.md']) {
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

  const files = ['a', 'b', 'nested/c', 'nested/d', 'nested/e'];
  await mkdir(join(root, 'tests/browser/nested'), { recursive: true });
  for (const file of files) {
    await writeFile(
      join(root, 'tests/browser', file + '.test.mjs'),
      `import { appendFileSync } from 'node:fs'; appendFileSync('ran', '${file}\\n');`,
    );
  }
  for (const index of [1, 2]) {
    await verify('--scope', 'browser', '--shard', index + '/2');
    const report = JSON.parse(
      await readFile(join(root, 'test-results', `verification-browser-${index}-of-2.json`), 'utf8'),
    );
    assert.equal(report.status, 'passed');
    assert.equal(report.shard, index + '/2');
  }
  assert.deepEqual((await readFile(join(root, 'ran'), 'utf8')).trim().split('\n').sort(), files);
  await assert.rejects(stat(join(root, 'test-results/verification-browser.json')), {
    code: 'ENOENT',
  });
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

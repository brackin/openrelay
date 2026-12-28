// @ts-check
// Release verification (npm run verify -- --scope all|core|browser): lint, build, tests, package,
// smoke.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { fingerprint } from './build/fingerprint.mjs';
import { mkdir, writeFile, rename, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const [option, scope = 'all', shardOption, shard] = args;
const [index, total] = (shard ?? '').split('/').map(Number);
if (
  (args.length && (option !== '--scope' || ![2, 4].includes(args.length))) ||
  !['all', 'core', 'browser'].includes(scope) ||
  (args.length === 4 &&
    (scope === 'all' ||
      shardOption !== '--shard' ||
      !/^[1-9]\d*\/[1-9]\d*$/.test(shard) ||
      !Number.isSafeInteger(total) ||
      index > total))
) {
  console.error('Usage: npm run verify -- [--scope all|core|browser [--shard index/total]]');
  process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
/** @type {{ scope: string, started_at: string, status: string, phases: { name: string, status: string, duration_ms: number }[], [result: string]: unknown }} */
const report = { scope, started_at: new Date().toISOString(), status: 'running', phases: [] };
if (shard) report.shard = shard;
const suffix = shard ? '-' + shard.replace('/', '-of-') : '';
const reportPath = 'test-results/verification-' + scope + suffix + '.json';
async function saveReport() {
  await mkdir('test-results', { recursive: true });
  await writeFile(reportPath + '.tmp', JSON.stringify(report, null, 2) + '\n');
  await rename(reportPath + '.tmp', reportPath);
}
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run verify.');
/** @param {string} name @param {string} command @param {string[]} arguments_ */
async function run(name, command, arguments_) {
  const phase = { name, status: 'running', duration_ms: 0 };
  report.phases.push(phase);
  const started = Date.now();
  await saveReport();
  console.log('\nChecking ' + name + '…');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(command, arguments_, { cwd: root, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code, signal) =>
        code === 0
          ? resolve(undefined)
          : reject(new Error(name + ' failed (' + (signal || code) + ').')),
      );
    });
    phase.status = 'passed';
  } catch (error) {
    phase.status = 'failed';
    throw error;
  } finally {
    phase.duration_ms = Date.now() - started;
    await saveReport();
  }
}
/** @param {string} name @param {string[]} arguments_ */
const node = (name, arguments_) => run(name, process.execPath, arguments_);
const parsedConcurrency = Number(process.env.OPENRELAY_TEST_CONCURRENCY);
const concurrency =
  Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 8
    ? parsedConcurrency
    : 3;
const testArgs = ['--test', `--test-concurrency=${concurrency}`];
if (shard) testArgs.push(`--test-shard=${shard}`);
/** @param {string} name @param {string} pattern */
function runTests(name, pattern) {
  // Node exits successfully when a glob or its selected shard matches no files.
  const files = globSync(pattern, { withFileTypes: true }).filter((file) => file.isFile());
  if (files.length < (shard ? index : 1))
    throw new Error(`No test files for ${pattern}${shard ? ' in shard ' + shard : ''}.`);
  return node(name, [...testArgs, pattern]);
}
// Run repository-wide checks once, even when CI splits the core files across workers.
const checkRelease = scope !== 'browser' && (!shard || index === 1);
try {
  // An interrupted new run must never leave the previous run's success in place.
  await saveReport();
  report.node = process.version;
  if (existsSync('.git')) {
    /** @param {...string} args */
    const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
    const head = git('rev-parse', 'HEAD'),
      status = git('status', '--porcelain');
    if (!head.status && head.stdout) report.commit = head.stdout.trim();
    if (status.status === 0) report.dirty = Boolean(status.stdout);
  }
  // Cheapest checks first: lint, then the build (which type-checks src/ with tsc).
  if (checkRelease) await node('lint', [npm, 'run', 'lint']);
  await node('native build', [npm, 'run', 'build:server']);
  report.source_sha256 = fingerprint(true);
  if (scope !== 'browser') await runTests('unit and API contracts', 'tests/core/**/*.test.mjs');
  if (scope !== 'core') await runTests('browser journeys', 'tests/browser/**/*.test.mjs');
  if (checkRelease) {
    await run('release package', 'python3', ['scripts/package-server.py']);
    report.package = JSON.parse(await readFile('dist/runtime/manifest.json', 'utf8'));
    await node('packaged server smoke test', [
      'scripts/smoke-server-package.mjs',
      'dist/runtime/openrelay-server.tar.gz',
    ]);
  }
  if (report.source_sha256 !== fingerprint(true))
    throw new Error('Verification inputs changed during the run. Rebuild and verify again.');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  console.error(error.message);
  process.exitCode = 1;
} finally {
  report.finished_at = new Date().toISOString();
  await saveReport();
  console.log('Verification ' + report.status + '. Report: ' + reportPath);
}

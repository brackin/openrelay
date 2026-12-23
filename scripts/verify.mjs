// @ts-check
// Release verification (npm run verify -- --scope all|core|browser): lint, build, tests, package,
// smoke.
import { spawn } from 'node:child_process';
import { readdir, mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const scope = args.length === 0 ? 'all' : args.length === 2 && args[0] === '--scope' ? args[1] : '';
if (!['all', 'core', 'browser'].includes(scope)) {
  console.error('Usage: npm run verify -- [--scope all|core|browser]');
  process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
/** @type {{ scope: string, started_at: string, status: string, phases: { name: string, status: string, duration_ms: number }[], [result: string]: unknown }} */
const report = { scope, started_at: new Date().toISOString(), status: 'running', phases: [] };
const reportPath = 'test-results/verification-' + scope + '.json';
async function saveReport() {
  await mkdir('test-results', { recursive: true });
  await writeFile(reportPath + '.tmp', JSON.stringify(report, null, 2) + '\n');
  await rename(reportPath + '.tmp', reportPath);
}
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run verify.');
const tests = async (directory) =>
  (await readdir(directory, { recursive: true }))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => directory + '/' + name);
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
const node = (name, arguments_) => run(name, process.execPath, arguments_);
try {
  // An interrupted new run must never leave the previous run's success in place.
  await saveReport();
  // Cheapest checks first: lint, then the build (which type-checks src/ with tsc).
  if (scope !== 'browser') await node('lint', [npm, 'run', 'lint']);
  await node('native build', [npm, 'run', 'build:server']);
  if (scope !== 'browser')
    await node('unit and API contracts', [
      '--test',
      '--test-concurrency=3',
      ...(await tests('tests/core')),
    ]);
  if (scope !== 'core')
    await node('browser journeys', [
      '--test',
      '--test-concurrency=3',
      ...(await tests('tests/browser')),
    ]);
  if (scope !== 'browser') {
    await run('release package', 'python3', ['scripts/package-server.py']);
    await node('packaged server smoke test', [
      'scripts/smoke-server-package.mjs',
      'dist/runtime/openrelay-server.tar.gz',
    ]);
  }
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

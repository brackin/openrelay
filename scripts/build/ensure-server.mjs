// @ts-check
// Runs before `npm start` in a source checkout: builds the server once when dist/server/worker.mjs
// is missing, and exits immediately once a build is already present.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

if (!existsSync('dist/server/worker.mjs')) {
  console.log('Building OpenRelay server for first launch…');
  const npm = process.env.npm_execpath;
  const args = ['run', 'build:server'];
  const result = spawnSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

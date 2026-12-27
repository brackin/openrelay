// @ts-check
// Check the complete source build before npm start. Packaged servers run directly.
import { existsSync, readFileSync } from 'node:fs';
import { fingerprint, stamp } from './fingerprint.mjs';
import { spawnSync } from 'node:child_process';

const built = existsSync('dist/server/worker.mjs');
const stale =
  built &&
  existsSync('src/index.ts') &&
  (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== fingerprint());
if (!built || stale) {
  console.log(
    stale
      ? 'Refreshing outdated or incomplete OpenRelay build…'
      : 'Building OpenRelay server for first launch…',
  );
  const npm = process.env.npm_execpath;
  const args = ['run', 'build:server'];
  const result = spawnSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// @ts-check
// SQLite records migration names, so editing an applied file can leave two installations
// with different schemas. Check the first parent of each merge, then the staged changes.
import { execFileSync } from 'node:child_process';

/** @param {...string} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
if (git('rev-parse', '--is-shallow-repository').trim() !== 'false')
  throw new Error('Migration checks need full history. Fetch it with git fetch --unshallow.');

const changes = ['--name-status', '--no-renames', '--', 'migrations/'];
const history = git(
  'log',
  '--format=',
  '--first-parent',
  '--full-history',
  '--reverse',
  ...changes,
);
const staged = git('diff', '--cached', ...changes);
let last = 0,
  count = 0;
for (const line of (history + staged).split('\n')) {
  if (!line) continue;
  const added = /^A\tmigrations\/(\d{4})(?:_[a-z0-9_]+)?\.sql$/.exec(line);
  if (!added || Number(added[1]) <= last)
    throw new Error(`Migrations are append-only. Add a new number after ${last}. Found ${line}`);
  last = Number(added[1]);
  count++;
}
console.log(`Checked ${count} migrations in Git history and the index.`);

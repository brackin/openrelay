// @ts-check
// Inspect staged blobs, not working files: force-adding an ignored file still fails.
import { execFileSync } from 'node:child_process';
/** @param {...string} args */
const git = (...args) => execFileSync('git', args, { maxBuffer: 16 * 1024 * 1024 });
const limit = 1024 * 1024;
const problems = [];
const blobs = [];
for (const entry of git('ls-files', '--stage', '-z').toString().split('\0').filter(Boolean)) {
  const match = /^(\d+) ([a-f0-9]+) (\d+)\t([\s\S]+)$/.exec(entry);
  if (!match) throw new Error('Cannot parse Git index.');
  const [, mode, oid, stage, path] = match;
  if (stage !== '0') {
    problems.push(`${path}: unresolved merge`);
    continue;
  }
  if (mode === '160000') continue; // A submodule is a commit, not a file blob.
  blobs.push({ path, oid });
}
// Ask Git about the staged objects in one process. Only object IDs go through
// the line protocol so filenames may still contain tabs and newlines.
const sizes = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objectsize)'], {
  input: blobs.map(({ oid }) => oid + '\n').join(''),
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
})
  .trimEnd()
  .split('\n');
for (const [index, { path, oid }] of blobs.entries()) {
  const [object, bytes] = sizes[index]?.split(' ') ?? [];
  const size = Number(bytes);
  if (object !== oid || !Number.isSafeInteger(size) || size < 0)
    throw new Error('Cannot read staged object for ' + path);
  if (size > limit) problems.push(`${path}: ${size} bytes exceeds the 1 MiB limit`);
  if (/\.(mp4|m4v|mov|webm|mkv|avi|zip|tgz|tar|gz)$/i.test(path)) {
    problems.push(`${path}: video and archive files belong outside Git`);
  }
  if (
    /\.(html?|svg)$/i.test(path) &&
    size <= limit &&
    /data:\s*video\//i.test(git('cat-file', 'blob', oid).toString())
  ) {
    problems.push(`${path}: embedded video belongs in local output`);
  }
}
if (problems.length) {
  console.error('Repository asset check failed:\n' + problems.join('\n'));
  process.exitCode = 1;
} else
  console.log(
    `Checked ${blobs.length} staged files: no video, archives, embedded video or files over 1 MiB.`,
  );

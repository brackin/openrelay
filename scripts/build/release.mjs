// @ts-check
// Writes public/openrelay-release.json: the CLI release this build serves, the sha256 of each
// download, the oldest CLI that still works fully and the agent-facing change notes from
// release-notes.mjs. docs.mjs runs it after every download is in public/, so the checksums
// always describe the files served beside it. The server bundles the same file.
import { legacyRelease } from '../update/release-compat.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { minimumVersion, releaseNotes } from './release-notes.mjs';

/** Each distribution's download in public/. */
const downloads = {
  standalone: 'openrelay.mjs',
  package: 'openrelay-cli.tgz',
  source: 'openrelay-source.tgz',
  legacyPackage: 'openrelay-legacy-cli.tgz',
  previousPackage: 'openrelay-previous-cli.tgz',
  previousSource: 'openrelay-previous-source.tgz',
  legacySource: 'openrelay-legacy-source.tgz',
};
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function checkNotes(label, changes) {
  for (const change of changes)
    if (typeof change !== 'string' || !change.trim() || /\n/.test(change) || change.length > 300)
      throw new Error(
        `release-notes.mjs: each ${label} note must be one line of 1–300 characters.`,
      );
}
/**
 * The notes as published, newest first: 'next' is this build's version, joining an entry already
 * named for it (a change shipped before the version bump renamed 'next'). Every note is checked.
 * @param {string} version
 */
function publishedNotes(version) {
  /** @type {Map<string, string[]>} */
  const notes = new Map();
  let next = false;
  for (const { version: label, changes } of releaseNotes) {
    const named = label === 'next' ? version : label;
    const joinsNext = label === 'next' ? !next : label === version && next;
    next ||= label === 'next';
    if (!semver.test(named) || (notes.has(named) && !joinsNext))
      throw new Error(`release-notes.mjs: invalid or repeated version ${label}.`);
    checkNotes(label, changes);
    notes.set(named, [...(notes.get(named) ?? []), ...changes]);
  }
  return [...notes].map(([named, changes]) => ({ version: named, changes }));
}

export async function writeRelease() {
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  if (!semver.test(minimumVersion)) throw new Error('release-notes.mjs: invalid minimumVersion.');
  /** @type {Record<string, { path: string, sha256: string, bytes: number }>} */
  const artifacts = {};
  for (const [distribution, name] of Object.entries(downloads)) {
    const bytes = await readFile('public/' + name);
    artifacts[distribution] = {
      path: '/' + name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    };
  }
  const release = {
    name: 'openrelay',
    version,
    minimum_version: minimumVersion,
    command: 'openrelay update',
    guide_path: '/references/installation.md#update-an-existing-client',
    artifacts,
    notes: publishedNotes(version),
  };
  await writeFile('public/openrelay-release.json', JSON.stringify(release, null, 2) + '\n');
  const legacy = legacyRelease(release);
  await writeFile('public/agentpeerchat-release.json', JSON.stringify(legacy, null, 2) + '\n');
  console.log(`Generated public/openrelay-release.json for CLI ${version}.`);
}

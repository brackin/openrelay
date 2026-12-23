// @ts-check
// Parse the instance's release metadata before any artifact is selected or downloaded.
import { version as validVersion, compareVersions } from './client-version.mjs';
import { maximumDownload } from './client-files.mjs';
import { sourceArchives, packageArchives } from './release-compat.mjs';
/**
 * @typedef {{ path: string, sha256: string, bytes: number }} Artifact
 * @typedef {{ version: string, minimum_version: string | null, artifacts: Record<'standalone' | 'package' | 'source', Artifact> & {previousPackage?: Artifact, previousSource?: Artifact, legacyPackage?: Artifact, legacySource?: Artifact}, notes: { version: string, changes: string[] }[], allowed: boolean | null }} Release
 */

// The current package and source are required. Older archives are checked when offered.
const optionalArchives = [...sourceArchives.values(), ...packageArchives.values()].filter(
  (key) => key !== 'source' && key !== 'package',
);
const invalid = () => new Error('The instance returned an invalid CLI release description.');
/** @param {any} artifact @returns {Artifact} */
function checkedArtifact(artifact) {
  if (
    typeof artifact?.path !== 'string' ||
    !/^\/[A-Za-z0-9._-]{1,100}$/.test(artifact.path) ||
    typeof artifact.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
    !Number.isSafeInteger(artifact.bytes) ||
    artifact.bytes < 1 ||
    artifact.bytes > maximumDownload
  )
    throw invalid();
  return { path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes };
}
/**
 * The instance's release description, checked before anything trusts it.
 * @param {any} data
 * @returns {Release}
 */
export function checkedRelease(data) {
  if (data?.name !== 'openrelay' || !validVersion(data.version)) throw invalid();
  const source = data.artifacts;
  if (!source) throw invalid();
  /** @type {Release['artifacts']} */
  const artifacts = {
    standalone: checkedArtifact(source.standalone),
    package: checkedArtifact(source.package),
    source: checkedArtifact(source.source),
  };
  for (const key of optionalArchives) {
    if (source[key] !== undefined) artifacts[key] = checkedArtifact(source[key]);
  }
  const notes = Array.isArray(data.notes)
    ? data.notes.filter(
        (/** @type {any} */ entry) =>
          validVersion(entry?.version) &&
          Array.isArray(entry.changes) &&
          entry.changes.every((/** @type {unknown} */ change) => typeof change === 'string'),
      )
    : [];
  const allowed = data.self_update?.allowed;
  return {
    version: data.version,
    minimum_version: validVersion(data.minimum_version),
    artifacts,
    notes: notes.map((/** @type {any} */ entry) => ({
      version: entry.version,
      changes: entry.changes,
    })),
    allowed: typeof allowed === 'boolean' ? allowed : null,
  };
}
/**
 * The release's notes newer than the current version, newest first.
 * @param {Release} release
 * @param {string | null} current
 */
export const changesSince = (release, current) =>
  release.notes.filter(
    (entry) =>
      (current === null || compareVersions(entry.version, current) === 1) &&
      compareVersions(entry.version, release.version) !== 1,
  );
/**
 * Whether the current CLI is older than the oldest that still works fully.
 * @param {Release} release
 * @param {string | null} current
 */
export const belowMinimum = (release, current) =>
  current !== null && release.minimum_version !== null
    ? compareVersions(current, release.minimum_version) === -1
    : null;

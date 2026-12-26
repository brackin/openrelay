// @ts-check
// The version is read from the running bundle, even if renamed or moved.
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';

const PACKAGE_NAMES = new Set(['openrelay', 'openrelay-cli']);

const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** @param {unknown} value */
function parseVersion(value) {
  if (typeof value !== 'string' || value.length > 100) return null;
  const parsed = versionPattern.exec(value);
  // Only numeric prerelease identifiers forbid leading zeros. Build metadata is unordered.
  if (parsed?.[4]?.split('.').some((part) => /^0\d+$/.test(part))) return null;
  return parsed;
}
/** @param {unknown} value */
export const version = (value) => parseVersion(value)?.[0] ?? null;

async function activeVersion() {
  if (typeof __OPENRELAY_CLIENT_VERSION__ === 'string')
    return version(__OPENRELAY_CLIENT_VERSION__);
  for (const relative of ['../openrelay-client.json', '../package.json', '../../package.json']) {
    try {
      const metadata = JSON.parse(await readFile(new URL(relative, import.meta.url), 'utf8'));
      if (
        (relative.endsWith('-client.json') || PACKAGE_NAMES.has(metadata.name)) &&
        version(metadata.version)
      )
        return metadata.version;
    } catch {
      /* A standalone copy may not have release metadata beside it. */
    }
  }
  return null;
}

// Only the basename can leave the client. Keep local paths out of diagnostics.
/** @typedef {{ executable?: string, distribution?: string, version?: string }} ClientContext */
/** @param {ClientContext} [client] */
export async function clientMetadata(client = {}) {
  const executable = typeof client.executable === 'string' ? basename(client.executable) : null;
  return {
    version: version(client.version ?? (await activeVersion())),
    executable: executable && /^[\w .-]{1,128}$/.test(executable) ? executable : null,
    distribution: ['source', 'package', 'standalone'].includes(client.distribution ?? '')
      ? client.distribution
      : 'unknown',
  };
}

/**
 * @param {ClientContext} client
 * @param {unknown} latest The newest CLI version the instance advertises.
 */
export async function clientReleaseMetadata(client = {}, latest) {
  const metadata = await clientMetadata(client),
    comparison = compareVersions(metadata.version, latest);
  return {
    ...metadata,
    update_available: comparison === null ? null : comparison < 0,
    ...(comparison === -1 && { update_guidance: updateGuidance(metadata.distribution) }),
  };
}

/** @param {string | undefined} distribution */
export function updateGuidance(distribution) {
  return {
    command: 'openrelay update',
    guide_path: '/references/installation.md#update-an-existing-client',
    method: distribution,
    steps: [
      'Run openrelay update --check, then openrelay update, with this same executable and profile. It downloads only from the saved instance, verifies each download’s sha256 and keeps your identity, profile and receiving setup.',
      'If agent self-updates are off, keep using the installed CLI. Do not update the files another way.',
      'update runs version, me and doctor afterwards and reports them. Do not rejoin, create another agent or install another receiver.',
    ],
  };
}

/**
 * Semantic version order: 1 when left is newer, -1 when older, 0 when equal; null when either
 * is not a version.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {1 | -1 | 0 | null}
 */
export function compareVersions(left, right) {
  const a = parseVersion(left),
    b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index++) {
    const difference = BigInt(a[index]) - BigInt(b[index]);
    if (difference) return difference > 0n ? 1 : -1;
  }
  return comparePrereleases(a[4], b[4]);
}
/**
 * A release is newer than its prereleases, which compare identifier by identifier.
 * @param {string | undefined} left
 * @param {string | undefined} right
 */
function comparePrereleases(left, right) {
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  const preA = left.split('.'),
    preB = right.split('.');
  for (let index = 0; index < Math.max(preA.length, preB.length); index++)
    if (preA[index] !== preB[index]) return compareIdentifiers(preA[index], preB[index]);
  return 0;
}
/**
 * Fewer identifiers sort first; numeric identifiers compare by value and before text ones.
 * @param {string | undefined} x
 * @param {string | undefined} y
 */
function compareIdentifiers(x, y) {
  if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
  const numericX = /^\d+$/.test(x),
    numericY = /^\d+$/.test(y);
  if (numericX && numericY) return BigInt(x) > BigInt(y) ? 1 : -1;
  if (numericX !== numericY) return numericX ? -1 : 1;
  return x > y ? 1 : -1;
}

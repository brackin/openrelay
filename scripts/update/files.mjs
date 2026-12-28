// @ts-check
// The files openrelay update writes: the regular files of a downloaded npm package archive,
// staged beside the files they replace and checked with node --check, then moved into place one
// atomic rename each, restoring the previous files if any rename fails.
import { writeState } from '../shared/private-state.mjs';
import { hash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { basename, dirname, join } from 'node:path';
import { chmod, copyFile, link, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';

/** The largest download update accepts. */
export const maximumDownload = 25 * 1024 * 1024;
/** @import {Artifact} from './manifest.mjs' */

/** Verify the standalone bytes even when they came from the package archive.
 * @param {Artifact} artifact @param {Buffer | undefined} bytes */
export function checkedBytes(artifact, bytes) {
  if (bytes?.length !== artifact.bytes || hash('sha256', bytes) !== artifact.sha256)
    throw new Error(
      `The download of ${artifact.path} did not match the instance’s sha256 checksum. Nothing was changed.`,
    );
  return bytes;
}

/**
 * One download from the saved instance, accepted only with the release's size and sha256.
 * @param {string} instance
 * @param {Artifact} artifact
 */
export async function download(instance, artifact) {
  const failed = (/** @type {string} */ reason) =>
    new Error(`The download of ${artifact.path} ${reason}. Nothing was changed.`);
  let response;
  try {
    response = await fetch(instance + artifact.path, {
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
    });
  } catch {
    throw failed('failed (connection error or timeout)');
  }
  if (!response.ok) throw failed(`failed with status ${response.status}`);
  if (!response.body) throw failed('was empty');
  // The release's size bounds the stream, whatever length the response declares.
  const bytes = Buffer.alloc(artifact.bytes);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > bytes.length)
      throw failed('did not match the instance’s sha256 checksum');
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return checkedBytes(artifact, bytes.subarray(0, size));
}

const unsafe = () =>
  new Error('The downloaded archive has an unexpected entry. Nothing was changed.');
/** @param {Buffer} tar @param {number} offset */
function readEntry(tar, offset) {
  const header = tar.subarray(offset, offset + 512);
  if (header.every((byte) => byte === 0)) return;
  const field = (/** @type {number} */ start, /** @type {number} */ length) => {
    const raw = header.subarray(start, start + length),
      end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? length : end).toString('utf8');
  };
  const size = parseInt(field(124, 12).trim() || '0', 8),
    type = field(156, 1) || '0';
  if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw unsafe();
  const body = tar.subarray(offset + 512, offset + 512 + size);
  const mode = parseInt(field(100, 8).trim() || '644', 8) & 0o755;
  return { field, size, type, body, mode };
}
/** @param {Buffer} tar */
function* archiveEntries(tar) {
  /** @type {string | undefined} */
  let longPath;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const entry = readEntry(tar, offset);
    if (!entry) return;
    const { field, size, type, body } = entry;
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? longPath;
      continue;
    }
    if (type === 'g') continue;
    const prefix = field(345, 155),
      path = longPath ?? (prefix ? prefix + '/' + field(0, 100) : field(0, 100));
    longPath = undefined;
    if (type === '5') continue;
    yield { path, type, body, mode: entry.mode };
  }
}
/**
 * The regular files of an npm package archive (gzip tar), by path below package/. Anything else,
 * or a path that could leave the installation, refuses the whole archive.
 * @param {Buffer} archive
 */
export function packageFiles(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 4 * maximumDownload });
  /** @type {Map<string, { bytes: Buffer, mode: number }>} */
  const files = new Map();
  for (const { path, type, body, mode } of archiveEntries(tar)) {
    if (
      type !== '0' ||
      !/^package\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(path) ||
      files.size >= 1000
    )
      throw unsafe();
    files.set(path.slice('package/'.length), { bytes: Buffer.from(body), mode: mode | 0o600 });
  }
  return files;
}

/** @param {string} target @param {string} staged @param {string} [entry] */
function checkJavaScript(target, staged, entry) {
  // A standalone download can be renamed to an extensionless command.
  if (target === entry || /\.(?:mjs|js)$/.test(target)) {
    const checked = spawnSync(process.execPath, ['--check', staged], {
      encoding: 'utf8',
      timeout: 60000,
    });
    if (checked.status !== 0)
      throw new Error(
        `The downloaded ${basename(target)} did not pass node --check. Nothing was changed.`,
      );
  }
}
/**
 * Writes every new file beside the one it replaces, with that file's permissions, and checks the
 * JavaScript with node --check. Throws, leaving nothing behind, when any check fails.
 * @param {Map<string, { bytes: Buffer, mode?: number }>} targets
 * @param {string} [entry] The installed JavaScript entry point, whatever its name.
 */
export async function stage(targets, entry) {
  const id = randomBytes(6).toString('hex');
  /** @type {{ target: string, staged: string, backup: string, existed: boolean }[]} */
  const staged = [];
  try {
    for (const [target, { bytes, mode }] of targets) {
      const existing = await stat(target).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      await mkdir(dirname(target), { recursive: true });
      const item = {
        target,
        // Keeps the extension, so node --check reads an .mjs file as a module.
        staged: join(dirname(target), `.openrelay-update-${id}-${basename(target)}`),
        backup: join(dirname(target), `.openrelay-previous-${id}-${basename(target)}`),
        existed: Boolean(existing),
      };
      staged.push(item);
      await writeFile(item.staged, bytes, { flag: 'wx' });
      await chmod(item.staged, existing ? existing.mode & 0o7777 : (mode ?? 0o644));
      checkJavaScript(target, item.staged, entry);
    }
  } catch (error) {
    await Promise.all(staged.map((item) => rm(item.staged, { force: true })));
    throw error;
  }
  return staged;
}
/**
 * Restore as much as possible and report every manual recovery step still needed.
 * @param {Awaited<ReturnType<typeof stage>>} done
 * @param {Set<string>} keep
 */
async function rollback(done, keep) {
  const actions = [];
  for (const item of done.reverse()) {
    try {
      if (item.existed) await rename(item.backup, item.target);
      else await rm(item.target, { force: true });
    } catch {
      const target = JSON.stringify(item.target);
      if (item.existed) {
        keep.add(item.backup);
        actions.push(`Restore ${target} from ${JSON.stringify(item.backup)}.`);
      } else actions.push(`Remove the newly installed file ${target}.`);
    }
  }
  return actions.length
    ? 'Rollback incomplete. ' + actions.join(' ')
    : 'The previous files were restored.';
}
/**
 * @param {Awaited<ReturnType<typeof stage>>} staged
 * @param {Set<string>} keep
 */
async function cleanup(staged, keep) {
  let failure;
  // A cleanup error must not hide the recovery instructions or interrupt other cleanup.
  for (const item of staged)
    for (const path of [item.staged, item.backup])
      if (!keep.has(path))
        await rm(path, { force: true }).catch((error) => {
          failure ??= error;
        });
  return failure;
}
/**
 * Move each staged file into place with one rename. Roll back in reverse order on failure,
 * retaining the previous version of any file that could not be restored.
 * @param {Awaited<ReturnType<typeof stage>>} staged
 * @param {{path:string,version:string}} [journal]
 */
export async function replace(staged, journal) {
  /** @type {typeof staged} */
  const done = [];
  const keep = new Set();
  let failure;
  try {
    // An interrupted process cannot run rollback. Never trust paths from the
    // marker. Recovery downloads a full verified set from the saved instance.
    if (journal) await writeState(journal.path, { version: journal.version });
    for (const item of staged) {
      if (item.existed)
        await link(item.target, item.backup).catch(() => copyFile(item.target, item.backup));
      await rename(item.staged, item.target);
      done.push(item);
    }
    if (journal) await rm(journal.path);
  } catch (error) {
    const outcome = await rollback(done, keep);
    failure = new Error(
      `Replacing the installed files failed (${error.code ?? 'error'}). ${outcome}`,
    );
  }
  const cleanupError = await cleanup(staged, keep);
  failure ??= cleanupError;
  if (failure) throw failure;
}

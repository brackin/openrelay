// @ts-check
// Shared delivery primitives: the one atomic private JSON writer (mode 0600), private runtime
// directories, and the retry backoff and abortable pause every delivery loop uses.
import { readFile, mkdir, open, rename, rm, link, lstat, chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

/**
 * Reads private JSON state; a missing file yields `fallback`.
 * @param {string} path
 * @param {unknown} [fallback]
 * @returns {Promise<any>}
 */
export async function readState(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

// Journals, cursors, profiles and supervisor state are durable before a send, ACK or
// handoff proceeds: write a private temporary file, fsync it, then rename (or, for a
// first-time create that must never replace another writer, hard-link) it into place.
/**
 * @param {string} path
 * @param {unknown} value JSON-serializable state.
 * @param {{ indent?: number, createOnly?: boolean }} [options] `createOnly` fails with EEXIST rather than replace a file.
 */
export async function writeState(path, value, { indent, createOnly = false } = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.writeFile(JSON.stringify(value, null, indent) + '\n');
    await file.sync();
    await file.close();
    file = null;
    if (createOnly) await link(temporary, path);
    else await rename(temporary, path);
    // The directory sync keeps the committed name across host crashes, to the extent the
    // filesystem supports it; it does not turn an ephemeral volume into persistent storage.
    if (process.platform !== 'win32') {
      const directory = await open(dirname(path), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } finally {
    await file?.close();
    await rm(temporary, { force: true });
  }
}

// The CLI owns its private state. A backup restore or copy that loosened a mode is tightened
// again (0700 folders, 0600 files); a symlink, the wrong kind of entry or another user's path
// is refused, so nothing outside this user's own state is followed or changed.
/**
 * @param {string} path
 * @param {'directory' | 'file'} kind
 * @returns {Promise<import('node:fs').Stats | null>} The entry, or null when it is refused.
 */
export async function ownPrivate(path, kind) {
  const info = await lstat(path);
  if (!(kind === 'directory' ? info.isDirectory() : info.isFile())) return null;
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null;
  if (info.mode & 0o077) await chmod(path, kind === 'directory' ? 0o700 : 0o600);
  return info;
}

// Sockets and locks live in a per-user temporary directory that nobody else may use.
/**
 * @param {string} path
 * @param {string} purpose Names the directory in the error.
 */
export async function privateDirectory(path, purpose) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await ownPrivate(path, 'directory')))
    throw new Error(purpose + ' directory must be a real directory owned by this user.');
  return path;
}

// Exponential retry delay, capped. Every listener, ingress and request retry uses it.
/** @type {(attempt: number, base: number, maximum: number) => number} */
export const backoff = (attempt, base, maximum) =>
  Math.min(maximum, base * 2 ** Math.min(attempt, 9));

// Wait `milliseconds` (null: until aborted), returning early when the signal aborts.
/**
 * @param {number | null} milliseconds
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
export function pause(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = milliseconds === null ? undefined : setTimeout(done, milliseconds);
    signal.addEventListener('abort', done, { once: true });
  });
}

// One native turn per checkout, even when two listener processes share it.
async function waitOnOwner(path) {
  const missing = Symbol('released');
  const owner = await readState(path, missing);
  if (owner === missing) return;
  if (!Number.isInteger(owner?.pid) || owner.pid < 1)
    throw Error('Inspect the invalid native workspace lock.');
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    await rm(path, { force: true });
    return;
  }
  await new Promise((r) => setTimeout(r, 200));
}
export async function workspaceTurn(cwd, signal, work) {
  const root = await privateDirectory(
    join(tmpdir(), 'openrelay-workspaces-' + (process.getuid?.() ?? 'user')),
    'Workspace lock',
  );
  const path = join(root, createHash('sha256').update(resolve(cwd)).digest('hex') + '.json');

  // Publish a complete owner record atomically. A second listener must never see an empty file.
  while (true) {
    if (signal?.aborted) throw Error('Receiver stopped before this workspace became available.');
    try {
      await writeState(path, { pid: process.pid }, { createOnly: true });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await waitOnOwner(path);
    }
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}

// @ts-check
// Shared delivery primitives: the one atomic private JSON writer (mode 0600), private runtime
// directories, and the retry backoff and abortable pause every delivery loop uses.
import { watch } from 'node:fs';
import { readFile, mkdir, open, rename, rm, link, lstat, chmod, realpath } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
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
 * @param {{ indent?: number, createOnly?: boolean, beforePublish?:()=>Promise<void> }} [options] `createOnly` fails with EEXIST rather than replace a file.
 */
export function writeState(path, value, options = {}) {
  return publish(path, value, options);
}

// A PID lock must be atomic for live readers, but it doesn't need to survive
// a reboot. Only publishLock can select that path. Receipts stay durable.
/** @param {string} path @param {unknown} value
 * @param {NonNullable<Parameters<typeof writeState>[2]> & {pidLock?:boolean}} options */
async function publish(
  path,
  value,
  { indent, createOnly = false, beforePublish, pidLock = false },
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.writeFile(JSON.stringify(value, null, indent) + '\n');
    if (!pidLock) await file.sync();
    await file.close();
    file = null;
    await beforePublish?.();
    if (createOnly) await link(temporary, path);
    else await rename(temporary, path);
    // The directory sync keeps the committed name across host crashes, to the extent the
    // filesystem supports it; it does not turn an ephemeral volume into persistent storage.
    if (!pidLock && process.platform !== 'win32') {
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
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function pause(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = milliseconds === null ? undefined : setTimeout(done, milliseconds);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// PID lock files. The complete owner record is published in one step, so no process sees an empty lock.
/** Locks this process holds or is taking. @type {Set<string>} */
const held = new Set();

/** Whether a lock's owner still runs, or null when the lock is gone. @param {string} path */
async function ownerRuns(path) {
  const missing = Symbol();
  const owner = await readState(path, missing).catch((error) => {
    if (error instanceof SyntaxError) return {}; // Left unfinished by a crash.
    throw error;
  });
  if (owner === missing) return null;
  // Our own PID in another lock file is from an earlier process, as in a restarted container.
  if (!Number.isInteger(owner?.pid) || owner.pid < 1 || owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}
/** @param {string} path */
async function publishLock(path) {
  while (true) {
    try {
      await publish(path, { pid: process.pid }, { createOnly: true, pidLock: true });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const running = await ownerRuns(path);
    if (running) return false;
    if (running === null) continue;
    // Only one contender can recheck and unlink a stale owner. Moving the
    // file aside first would briefly remove a newly acquired live lock.
    // A crash during reclamation leaves an ordinary recoverable PID lock.
    const finish = await takeLock(path + '.reclaim');
    if (!finish) return false;
    try {
      if ((await ownerRuns(path)) === false) await rm(path, { force: true });
    } finally {
      await finish();
    }
  }
}
/**
 * Takes a PID lock, replacing one whose owner has ended.
 * @param {string} path
 * @returns {Promise<(() => Promise<void>) | null>} Its release, or null while another holder runs.
 */
export async function takeLock(path) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  path = join(await realpath(dirname(path)), basename(path));
  if (held.has(path)) return null;
  held.add(path);
  let taken = false;
  try {
    taken = await publishLock(path);
  } finally {
    if (!taken) held.delete(path);
  }
  if (!taken) return null;
  return async () => {
    if (!taken) return;
    taken = false;
    await rm(path, { force: true });
    held.delete(path);
  };
}

/** Serialize checkpoint publication across CLI processes. @param {string} path */
export async function lockCursor(path) {
  const start = Date.now();
  for (;;) {
    const unlock = await takeLock(path + '.lock');
    if (unlock) return unlock;
    if (Date.now() - start > 30000)
      throw Error('Another reader is still publishing this checkpoint.');
    await pause(50);
  }
}

// A release can come from another process. A change only prompts another
// exclusive lock attempt. Poll as a fallback for missed events and dead owners.
/** @param {string} path @param {AbortSignal|undefined} signal @param {number} fallbackMs */
export async function waitForLockChange(path, signal, fallbackMs) {
  const change = new AbortController();
  /** @type {import('node:fs').FSWatcher | undefined} */ let watcher;
  try {
    watcher = watch(path, () => change.abort());
    watcher.on('error', () => watcher?.close());
  } catch (error) {
    // The owner released the lock between our attempt and watch registration.
    if (error.code === 'ENOENT') return;
  }
  try {
    await pause(fallbackMs, signal ? AbortSignal.any([signal, change.signal]) : change.signal);
  } finally {
    watcher?.close();
  }
}

/** @param {string} path @param {AbortSignal|undefined} signal
 * @param {{fallbackMs:number, stopped?:string}} options */
export async function waitForLock(path, signal, { fallbackMs, stopped }) {
  for (;;) {
    if (signal?.aborted && stopped) throw Error(stopped);
    signal?.throwIfAborted();
    const release = await takeLock(path);
    if (release) return release;
    await waitForLockChange(path, signal, fallbackMs);
  }
}

// One native turn per checkout, even when two listener processes share it.
/** @template T @param {string} cwd @param {AbortSignal|undefined} signal @param {()=>Promise<T>} work */
export async function workspaceTurn(cwd, signal, work) {
  const root = await privateDirectory(
    join(tmpdir(), 'openrelay-workspaces-' + (process.getuid?.() ?? 'user')),
    'Workspace lock',
  );
  const path = join(
    root,
    createHash('sha256')
      .update(await realpath(cwd))
      .digest('hex') + '.json',
  );

  const release = await waitForLock(path, signal, {
    fallbackMs: 200,
    stopped: 'Receiver stopped before this workspace became available.',
  });
  try {
    signal?.throwIfAborted();
    return await work();
  } finally {
    await release();
  }
}

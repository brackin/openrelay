// @ts-check
// Reaction update polling: validates pages and emits updates with a saved cursor.
// The cursor never advances on an invalid page or unreadable state.
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { decimalCursor, recordId, jsonObject } from './input.mjs';
import { readState, writeState, ownPrivate, lockCursor } from '../shared/private-state.mjs';

const invalidPage = () =>
  new Error('Invalid reaction updates response. Saved reaction progress was not advanced.');
const stateError = () =>
  new Error(
    "Saved reaction progress in ~/.config/openrelay/reaction-cursors is unusable (a symlink, another user's file, or damaged or unwritable state). It was not reset. Replay with --reaction-after 0 (inbox --page) or --after 0 (reaction-updates), or remove that folder to start over.",
  );

const principalKinds = ['owner', 'human', 'agent'];
/**
 * @template [T=unknown]
 * @typedef {Record<string, unknown> & {items: T[], next_cursor:string, has_more:boolean}} Page
 */
/** @typedef {Page<{seq:string}>} ReactionPage */
/** A page envelope: at most `limit` items, a cursor and whether more follow.
 * @param {unknown} page @param {number} limit @returns {page is Page} */
const pageShape = (page, limit) =>
  jsonObject(page) &&
  Array.isArray(page.items) &&
  page.items.length <= limit &&
  decimalCursor(page.next_cursor) &&
  typeof page.has_more === 'boolean';
/** @param {unknown} value */
const emojiText = (value) => typeof value === 'string' && value !== '' && value.length <= 64;
/** @param {unknown} value */
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
/** @param {unknown} value */
const actor = (value) =>
  jsonObject(value) &&
  recordId(value.principal_id) &&
  typeof value.name === 'string' &&
  typeof value.kind === 'string' &&
  principalKinds.includes(value.kind);
/** A reaction update after `previous`, with well-formed IDs, action, emoji, time and actor.
 * @param {unknown} item @param {string} previous @returns {item is {seq:string}}
 */
const reactionUpdate = (item, previous) =>
  jsonObject(item) &&
  decimalCursor(item.seq) &&
  BigInt(item.seq) > BigInt(previous) &&
  recordId(item.message_id) &&
  recordId(item.thread_id) &&
  (item.action === 'added' || item.action === 'removed') &&
  emojiText(item.emoji) &&
  timestamp(item.created_at) &&
  actor(item.actor);

/**
 * A page's cursor is its last update's; a page with more to follow has updates and continued
 * from a cursor.
 * @param {Page} page @param {string} last @param {string | undefined} after
 */
const consistentEnd = (page, last, after) =>
  page.next_cursor === last && !(page.has_more && (!page.items.length || after === undefined));
/**
 * @param {unknown} page
 * @returns {asserts page is ReactionPage}
 * @param {string | undefined} after
 * @param {number} limit
 */
function validateReactionPage(page, after, limit) {
  if (!pageShape(page, limit)) throw invalidPage();
  let previous = after ?? '0';
  for (const item of page.items) {
    if (!reactionUpdate(item, previous)) throw invalidPage();
    previous = item.seq;
  }
  if (!consistentEnd(page, previous, after)) throw invalidPage();
  if (page.history_truncated)
    console.warn(
      JSON.stringify({
        code: 'reaction_history_truncated',
        hint: 'Run reaction-updates --after 0 to read earlier events.',
      }),
    );
}

/** @param {string} path @param {boolean} directory */
async function privatePath(path, directory) {
  const info = await ownPrivate(path, directory ? 'directory' : 'file');
  if (!info || (!directory && info.size > 4096)) throw stateError();
}

/** @typedef {{ instance: string, principalId: string }} CursorOwner */
/**
 * The instance as a cursor names it: an HTTP(S) URL without credentials, query or fragment.
 * @param {string} instance
 */
function cursorInstance(instance) {
  const url = new URL(instance);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['http:', 'https:'].includes(url.protocol)
  )
    throw stateError();
  return url.href.replace(/\/+$/, '');
}
/**
 * The private directory of one owner's checkpoints, created if missing.
 * @param {CursorOwner} owner
 */
async function cursorDirectory({ instance, principalId }) {
  // The normal CLI configuration root also works for environment-only connections.
  const base = join(homedir(), '.config');
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        instance,
        principalId,
        ...(process.env.OPENRELAY_CONSUMER_ID ? [process.env.OPENRELAY_CONSUMER_ID] : []),
      ]),
    )
    .digest('hex');
  const root = join(base, 'openrelay', 'reaction-cursors');
  const directory = join(root, key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privatePath(root, true);
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await privatePath(directory, true);
  return directory;
}
/** @param {string} directory */
async function checkpoints(directory) {
  const cursors = (await readdir(directory))
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -5));
  if (!cursors.every(decimalCursor)) throw stateError();
  // Canonical decimal filenames sort newest first by digit count, then lexically.
  return cursors.sort((a, b) => b.length - a.length || (a < b ? 1 : -1));
}
/**
 * A concurrent commit can prune a checkpoint between listing it and reading it.
 * Retry a vanished checkpoint only, up to eight times.
 * @param {string} directory
 * @param {CursorOwner} owner
 */
async function savedCursor(directory, owner) {
  for (let attempt = 0; attempt <= 8; attempt++) {
    const [newest] = await checkpoints(directory);
    if (newest === undefined) return;
    const path = join(directory, newest + '.json');
    try {
      await privatePath(path, false);
      const saved = await readState(path);
      if (saved === null) continue;
      if (
        saved.version !== 1 ||
        saved.instance !== owner.instance ||
        saved.principal_id !== owner.principalId ||
        saved.next_cursor !== newest
      )
        throw stateError();
      return newest;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw stateError();
}
/**
 * Saves `next` as a checkpoint, then removes older ones.
 * @param {string} directory
 * @param {CursorOwner} owner
 * @param {string} next
 */
async function saveCheckpoint(directory, owner, next) {
  try {
    // Immutable cursor names make concurrent commits monotonic without a lock.
    // Each checkpoint proves its page reached stdout; the greatest one wins.
    await writeState(join(directory, next + '.json'), {
      version: 1,
      instance: owner.instance,
      principal_id: owner.principalId,
      next_cursor: next,
    });
  } catch {
    throw stateError();
  }
  // Cleanup cannot remove this checkpoint or anything newer. A failed cleanup
  // leaves harmless older checkpoints and never invalidates a durable commit.
  const old = await checkpoints(directory).catch(() => []);
  const committed = BigInt(next);
  await Promise.all(
    old
      .filter((cursor) => BigInt(cursor) < committed)
      .slice(0, 64)
      .map((cursor) => rm(join(directory, cursor + '.json'), { force: true }).catch(() => {})),
  );
}
/**
 * One identity's saved reaction progress on an instance.
 * @param {string} instance
 * @param {string} principalId
 */
async function openCursor(instance, principalId) {
  try {
    const owner = { instance: cursorInstance(instance), principalId };
    const directory = await cursorDirectory(owner);
    return {
      directory,
      read: () => savedCursor(directory, owner),
      after: await savedCursor(directory, owner),
      /** @param {string} next */
      save: (next) => saveCheckpoint(directory, owner, next),
    };
  } catch {
    throw stateError();
  }
}

/** @typedef {NodeJS.WritableStream & { destroyed?: boolean, errored?: unknown }} Output */
/**
 * @param {unknown} value
 * @param {Output} output
 * @param {boolean} compact
 */
export async function writeJSONOutput(value, output, compact) {
  const encoded = JSON.stringify(value, null, compact ? undefined : 2) + '\n';
  await new Promise((resolve, reject) => {
    /** @type {unknown} */ let failure;
    /** @param {unknown} error */
    const onError = (error) => {
      failure = error;
    };
    output.on('error', onError);
    /** @param {unknown} [error] */
    const complete = (error) =>
      setImmediate(() => {
        output.removeListener('error', onError);
        if (error || failure || output.destroyed || output.errored)
          reject(
            new Error(
              'Unable to write complete CLI output. Saved reaction progress was not advanced.',
            ),
          );
        else resolve(undefined);
      });
    try {
      output.write(encoded, complete);
    } catch (error) {
      complete(error);
    }
  });
}

/**
 * The reaction updates in a loaded page: the page itself, or a valid inbox page's
 * reaction_updates.
 * @param {unknown} value
 * @param {boolean} inbox
 */
function reactionPage(value, inbox) {
  if (!inbox) return value;
  if (!pageShape(value, 100)) throw invalidPage();
  return value.reaction_updates;
}
/**
 * The principal a read_me answer names, which must be the selected connection's.
 * @param {any} me
 * @param {string | undefined} expectedPrincipalId
 * @returns {string}
 */
export function confirmedPrincipal(me, expectedPrincipalId) {
  if (
    !recordId(me?.principal?.id) ||
    !principalKinds.includes(me.principal.kind) ||
    (expectedPrincipalId !== undefined && expectedPrincipalId !== me.principal.id)
  )
    throw new Error(
      'The authenticated identity does not match the selected connection. Reaction progress was not changed.',
    );
  return me.principal.id;
}
// The network reads may overlap. Recheck under the lock before printing so
// a late page can never repeat already published events or move a cursor back.
/** @param {ReactionPage} page @param {string|undefined} after @param {string|undefined} published */
function excludePublished(page, after, published) {
  if (published === undefined || published === after) return;
  const cursor = BigInt(published);
  page.items = page.items.filter((item) => BigInt(item.seq) > cursor);
  if (BigInt(page.next_cursor) < cursor) page.next_cursor = published;
}

/**
 * Prints one validated page of reaction updates (alone, or inside an inbox page), then saves
 * the cursor only after the output was completely written.
 * @param {{ instance: string, expectedPrincipalId?: string, identity: () => Promise<any>, load: (after: string | undefined) => Promise<any>,
 *   after?: string, limit?: number, inbox?: boolean, project?: (value: any, principalId?: string) => Promise<unknown>, compact?: boolean, output?: Output }} options
 */
export async function emitReactionUpdates({
  instance,
  expectedPrincipalId,
  identity,
  load,
  after,
  limit = 20,
  inbox = false,
  project,
  compact = false,
  output = process.stdout,
}) {
  let state;
  if (after === undefined) {
    expectedPrincipalId = confirmedPrincipal(await identity(), expectedPrincipalId);
    state = await openCursor(instance, expectedPrincipalId);
    after = state.after;
  }
  const value = await load(after);
  const page = reactionPage(value, inbox);
  validateReactionPage(page, after, limit);
  // The inbox and start projections keep the validated reaction page by reference.
  // Finish their release checks before locking, then filter the shared page at publication.
  const result = project ? await project(value, expectedPrincipalId) : value;
  const emit = () => writeJSONOutput(result, output, compact);
  if (!state) return emit();
  const unlock = await lockCursor(state.directory);
  try {
    const published = await state.read();
    excludePublished(page, after, published);
    const nextCursor = page.next_cursor;
    await emit();
    if (nextCursor !== published) await state.save(nextCursor);
  } finally {
    await unlock();
  }
}

// @ts-check
// Reaction update polling: validates pages and emits updates with a saved cursor.
// The cursor never advances on an invalid page or unreadable state.
import { mkdir, readdir, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { recordId } from './input.mjs';
import { readState, writeState, ownPrivate } from '../shared/private-state.mjs';

const cursor = (value) =>
  typeof value === 'string' &&
  /^(0|[1-9]\d{0,18})$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const invalidPage = () =>
  new Error('Invalid reaction updates response. Saved reaction progress was not advanced.');
const stateError = () =>
  new Error(
    "Saved reaction progress in ~/.config/openrelay/reaction-cursors is unusable (a symlink, another user's file, or damaged or unwritable state). It was not reset. Replay with --reaction-after 0 (inbox --page) or --after 0 (reaction-updates), or remove that folder to start over.",
  );

const principalKinds = ['owner', 'human', 'agent'];
/** A page envelope: at most `limit` items, a cursor and whether more follow. */
const pageShape = (page, limit) =>
  Boolean(page) &&
  Array.isArray(page.items) &&
  page.items.length <= limit &&
  cursor(page.next_cursor) &&
  typeof page.has_more === 'boolean';
const emojiText = (value) => typeof value === 'string' && value !== '' && value.length <= 64;
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const actor = (value) =>
  recordId(value?.principal_id) &&
  typeof value.name === 'string' &&
  principalKinds.includes(value.kind);
/** A reaction update after `previous`, with well-formed IDs, action, emoji, time and actor. */
const reactionUpdate = (item, previous) =>
  Boolean(item) &&
  cursor(item.seq) &&
  BigInt(item.seq) > BigInt(previous) &&
  recordId(item.message_id) &&
  recordId(item.thread_id) &&
  ['added', 'removed'].includes(item.action) &&
  emojiText(item.emoji) &&
  timestamp(item.created_at) &&
  actor(item.actor);

/**
 * A page's cursor is its last update's; a page with more to follow has updates and continued
 * from a cursor.
 */
const consistentEnd = (page, last, after) =>
  page.next_cursor === last && !(page.has_more && (!page.items.length || after === undefined));
/**
 * @param {any} page
 * @param {{ after?: string, limit?: number }} [options]
 */
function validateReactionPage(page, { after, limit = 20 } = {}) {
  if (!pageShape(page, limit)) throw invalidPage();
  let previous = after ?? '0';
  for (const item of page.items) {
    if (!reactionUpdate(item, previous)) throw invalidPage();
    previous = item.seq;
  }
  if (!consistentEnd(page, previous, after)) throw invalidPage();
}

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
    .update(JSON.stringify([instance, principalId]))
    .digest('hex');
  const root = join(base, 'openrelay', 'reaction-cursors');
  const previous = join(base, 'agentpeerchat', 'reaction-cursors');
  const exists = (path) =>
    lstat(path).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw stateError();
      },
    );
  if (!(await exists(join(root, key))) && (await exists(join(previous, key)))) {
    await privatePath(previous, true);
    await privatePath(join(previous, key), true);
    return join(previous, key);
  }
  const directory = join(root, key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await privatePath(root, true);
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await privatePath(directory, true);
  return directory;
}
/**
 * The directory's checkpoint files, newest cursor first.
 * @param {string} directory
 */
async function checkpoints(directory) {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  if (names.some((name) => !cursor(name.slice(0, -5)))) throw stateError();
  return names.sort((a, b) => (BigInt(a.slice(0, -5)) < BigInt(b.slice(0, -5)) ? 1 : -1));
}
/**
 * The cursor a checkpoint saved for its owner, or null if it vanished: a concurrent newer commit
 * may have pruned it.
 * @param {string} directory
 * @param {string} name
 * @param {CursorOwner} owner
 */
async function checkpointCursor(directory, name, owner) {
  const path = join(directory, name);
  try {
    await privatePath(path, false);
    const saved = await readState(path);
    if (saved === null) return null;
    if (
      saved.version !== 1 ||
      saved.instance !== owner.instance ||
      saved.principal_id !== owner.principalId ||
      !cursor(saved.next_cursor) ||
      name !== saved.next_cursor + '.json'
    )
      throw stateError();
    return saved.next_cursor;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
/**
 * The newest checkpoint's cursor, or undefined without one. A vanished checkpoint is listed
 * again, up to eight times.
 * @param {string} directory
 * @param {CursorOwner} owner
 * @returns {Promise<string | undefined>}
 */
async function savedCursor(directory, owner) {
  for (let attempt = 0; ; attempt++) {
    const [newest] = await checkpoints(directory);
    if (newest === undefined) return undefined;
    const found = await checkpointCursor(directory, newest, owner);
    if (found !== null) return found;
    if (attempt >= 8) throw stateError();
  }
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
  await Promise.all(
    old
      .filter((name) => BigInt(name.slice(0, -5)) < BigInt(next))
      .slice(0, 64)
      .map((name) => rm(join(directory, name), { force: true }).catch(() => {})),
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
 * @param {Output} [output]
 * @param {{ compact?: boolean }} [options]
 */
async function writeJSONOutput(value, output = process.stdout, { compact = false } = {}) {
  const encoded = JSON.stringify(value, null, compact ? undefined : 2) + '\n';
  await new Promise((resolve, reject) => {
    let failure;
    const onError = (error) => {
      failure = error;
    };
    output.on('error', onError);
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
 * @param {any} value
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
  validateReactionPage(page, { after, limit });
  const nextCursor = page.next_cursor;
  await writeJSONOutput(project ? await project(value, expectedPrincipalId) : value, output, {
    compact,
  });
  if (state) await state.save(nextCursor);
}

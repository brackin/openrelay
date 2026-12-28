// @ts-check
// The channel transcript and its reply thread share the same history cursors.

/** @import {Message} from '../types.js' */
/**
 * @typedef {{ items: Message[], next_cursor: string, has_more: boolean }} Page
 * @typedef {{ items: Map<string, Message>, olderCursor: string, hasOlder: boolean, latestSeq: number,
 *   loaded: boolean, busy: boolean, moreLatest?: boolean, settled?: Promise<void>,
 *   readingOlder?: Promise<void>, root?: { seq: number } }} PagedHistory
 * @typedef {'initial' | 'latest' | 'older'} PageMode
 */

/** @returns {PagedHistory} */
export const emptyHistory = () => ({
  items: new Map(),
  olderCursor: '0',
  hasOlder: false,
  latestSeq: 0,
  loaded: false,
  busy: false,
});

/**
 * Initial history establishes both cursors. Once loaded, new arrivals can pass
 * an older page in flight. Two readers must never advance the same cursor.
 * @param {PagedHistory} view @param {PageMode} mode @returns {PageMode | boolean}
 */
function loadMode(view, mode) {
  if (view.busy || (view.readingOlder && mode !== 'latest')) return false;
  if (!view.loaded) return 'initial';
  if (mode === 'older' && !view.hasOlder) return true;
  return mode;
}
/** @param {PagedHistory} view @param {PageMode} mode @param {number} pageSize */
function pageQuery(view, mode, pageSize) {
  const after =
    mode === 'initial' ? '0' : mode === 'older' ? view.olderCursor : String(view.latestSeq);
  return `order=${mode === 'latest' ? 'asc' : 'desc'}&after=${encodeURIComponent(after)}&limit=${pageSize}`;
}
/** Text edits and topic status have independent versions.
 * @param {Partial<Message> | undefined} message @param {Partial<Message> | undefined} edit */
export function applyNewerEdit(message, edit) {
  if (!message || !edit?.edited_at || (message.edited_at && message.edited_at >= edit.edited_at))
    return false;
  message.content = edit.content;
  message.edited_at = edit.edited_at;
  return true;
}

/** @param {Map<string,Message>} items @param {Message[]} messages */
export function mergeMessages(items, messages) {
  const size = items.size;
  for (const message of messages) {
    applyNewerEdit(message, items.get(message.id));
    items.set(message.id, message);
  }
  return items.size - size;
}

/**
 * Merges a page by ID, reporting new items and whether a further read can advance.
 * Older and initial pages move the older cursor; newer and initial pages advance the latest
 * sequence.
 * @param {PagedHistory} view @param {PageMode} mode @param {Page} page
 */
function mergePage(view, mode, page) {
  const previous = view.latestSeq;
  const added = mergeMessages(view.items, page.items);
  if (mode !== 'latest') {
    view.olderCursor = page.next_cursor;
    view.hasOlder = Boolean(page.has_more);
  }
  if (mode !== 'older')
    view.latestSeq = Math.max(
      view.latestSeq,
      view.root?.seq ?? 0,
      ...page.items.map((item) => Number(item.seq)),
      0,
    );
  view.loaded = true;
  const more = mode === 'latest' && page.has_more;
  // A stagnant cursor is an incomplete read, not a reason to spin.
  return { added, more, canContinue: more && view.latestSeq > previous };
}
/**
 * A message jump may be waiting on either cursor. Keep the shared controls
 * busy until the last outstanding page has finished.
 * @param {PagedHistory} view @param {PageMode} mode
 * @param {HistoryOptions} parts
 */
function holdHistory(view, mode, { list, more, initial, valid }) {
  /** @type {() => void} */ let settled = () => {};
  /** @type {Promise<void>} */
  const pending = new Promise((resolve) => {
    settled = resolve;
  });
  const older = mode === 'older';
  if (older) view.readingOlder = pending;
  else {
    view.settled = pending;
    view.busy = true;
    view.moreLatest = false;
  }
  list.setAttribute('aria-busy', 'true');
  more.disabled = true;
  if (mode === 'initial') initial?.();
  return () => {
    settled();
    if (older) view.readingOlder = undefined;
    else view.busy = false;
    if (!valid() || view.busy || view.readingOlder) return;
    list.setAttribute('aria-busy', 'false');
    more.disabled = false;
  };
}

/**
 * @typedef {{ list: HTMLElement, more: HTMLButtonElement, pageSize: number, valid: () => boolean,
 *   first?: unknown, request: (query: string) => Promise<any>, accept: (result: any) => Page,
 *   initial?: () => void, finish: (mode: PageMode, added: boolean) => unknown }} HistoryOptions
 */
/** @param {PagedHistory} view @param {PageMode} mode @param {HistoryOptions} options */
async function readBatch(view, mode, { pageSize, valid, first, request, accept, finish }) {
  let added = 0,
    pages = 0,
    batch;
  try {
    do {
      // A change snapshot may already carry the first ascending page.
      const result = first ?? (await request(pageQuery(view, mode, pageSize)));
      first = undefined;
      if (!valid()) return;
      batch = mergePage(view, mode, accept(result));
      added += batch.added;
      // Show the first page before another round trip. Batch the remaining
      // paints so a long backlog doesn't repeatedly lay out the transcript.
      if (++pages === 1 && batch.canContinue) {
        added = 0;
        await finish(mode, batch.added > 0);
      }
    } while (batch.canContinue && pages < 5);
  } catch (error) {
    // The cursor already covers successful pages. Show them now even if the
    // connection drops, then let the next sync resume at the failed page.
    if (added && valid()) await finish(mode, true);
    throw error;
  }
  await finish(mode, added > 0);
  return batch;
}

/**
 * Loads one mode of a paged history. 'initial' reads the newest page, 'older' follows the
 * older cursor, and 'latest' reads newer items by sequence, following has_more for up to
 * five pages. Messages merge by ID. finish runs before the history is released, and the
 * result is false when the view changed or more newer pages remain.
 * @param {PagedHistory} view
 * @param {PageMode} requested
 * @param {HistoryOptions} options
 * @returns {Promise<boolean>}
 */
export async function loadPages(view, requested, options) {
  const mode = loadMode(view, requested);
  if (typeof mode === 'boolean') return mode;
  if (mode !== 'latest' && options.first) options = { ...options, first: undefined };
  const settled = holdHistory(view, mode, options);
  try {
    const batch = await readBatch(view, mode, options);
    if (!batch || !options.valid()) return false;
    if (mode !== 'older') view.moreLatest = batch.canContinue;
    return !batch.more;
  } catch (error) {
    if (options.valid()) throw error;
    return false;
  } finally {
    settled();
  }
}

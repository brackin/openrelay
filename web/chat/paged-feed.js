// @ts-check
// Paged history shared by the chat transcript, its reply thread and the paged lists
// (Tasks, Inbox, agent mailbox): cursors, older pages, merging and de-duplication.

/**
 * @typedef {{ id: string, seq?: number | string }} PagedItem
 * @typedef {{ items: PagedItem[], next_cursor: string, has_more: boolean }} Page
 * @typedef {{ items: Map<string, any>, olderCursor: string, hasOlder: boolean, latestSeq: number,
 *   loaded: boolean, busy: boolean, settled?: Promise<void>, root?: { seq: number } }} PagedHistory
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
 * Appends a later page to a list, skipping items it already holds.
 * @template {{ id: string }} T
 * @param {T[]} items
 * @param {T[]} page
 */
export const appendPage = (items, page) => {
  const existing = new Set(items.map((item) => item.id));
  return [...items, ...page.filter((item) => !existing.has(item.id))];
};

/**
 * The mode a load runs in, or its result when there is nothing to load: false while another load
 * runs, true when no older page remains. A history not loaded yet starts with its newest page.
 * @param {PagedHistory} view @param {PageMode} mode @returns {PageMode | boolean}
 */
function loadMode(view, mode) {
  if (view.busy) return false;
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
/**
 * Merges a page into the history by ID and returns how many of its items the history lacked.
 * Older and initial pages move the older cursor; newer and initial pages advance the latest
 * sequence.
 * @param {PagedHistory} view @param {PageMode} mode @param {Page} page
 */
function mergePage(view, mode, page) {
  let added = 0;
  for (const item of page.items) {
    if (!view.items.has(item.id)) added++;
    view.items.set(item.id, item);
  }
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
  return added;
}
/**
 * Marks a history busy, with a settled promise for those waiting on it, and shows an initial
 * load's placeholder. Returns the function that settles it.
 * @param {PagedHistory} view @param {PageMode} mode
 * @param {{ list: HTMLElement, more: HTMLButtonElement, initial?: () => void }} parts
 */
function holdHistory(view, mode, { list, more, initial }) {
  /** @type {() => void} */ let settled = () => {};
  view.settled = new Promise((resolve) => {
    settled = resolve;
  });
  view.busy = true;
  list.setAttribute('aria-busy', 'true');
  more.disabled = true;
  if (mode === 'initial') initial?.();
  return settled;
}
/** @param {PagedHistory} view @param {HTMLElement} list @param {HTMLButtonElement} more */
function releaseHistory(view, list, more) {
  view.busy = false;
  list.setAttribute('aria-busy', 'false');
  more.disabled = false;
}

/**
 * Loads one mode of a paged history. 'initial' reads the newest page, 'older' follows the
 * older cursor, and 'latest' reads newer items by sequence, following has_more for up to
 * five pages. Messages merge by ID. finish runs before the history is released, and the
 * result is false when the view changed or more newer pages remain.
 * @param {PagedHistory} view
 * @param {PageMode} requested
 * @param {{ list: HTMLElement, more: HTMLButtonElement, pageSize: number, valid: () => boolean,
 *   request: (query: string) => Promise<any>, accept: (result: any) => Page,
 *   initial?: () => void, finish: (mode: PageMode, added: boolean) => unknown }} options
 * @returns {Promise<boolean>}
 */
export async function loadPages(
  view,
  requested,
  { list, more, pageSize, valid, request, accept, initial, finish },
) {
  const mode = loadMode(view, requested);
  if (typeof mode === 'boolean') return mode;
  const settled = holdHistory(view, mode, { list, more, initial });
  try {
    let again = false,
      pages = 0,
      added = 0;
    do {
      const result = await request(pageQuery(view, mode, pageSize));
      if (!valid()) return false;
      const page = accept(result);
      added += mergePage(view, mode, page);
      again = mode === 'latest' && page.has_more;
      pages++;
    } while (again && pages < 5);
    await finish(mode, added > 0);
    return valid() && !again;
  } catch (error) {
    if (valid()) throw error;
    return false;
  } finally {
    settled();
    if (valid()) releaseHistory(view, list, more);
  }
}

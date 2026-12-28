// @ts-check
// Edits apply to both open transcripts and any page already on the way. A page
// requested later will read the saved version directly from the server.
/** @import { Changes, Chat } from './chat-state.js' */
import { applyNewerEdit } from './paged-feed.js';
import { editThreadPreview } from './chat-sidebar-preview.js';
import { renderBranch, renderFeed } from './chat-transcript.js';

/** @typedef {{ id: string, thread_id?: string, content: unknown, edited_at: string }} Edit */

/** @param {any} page @param {Map<string,Edit>} pending */
function mergeEdits(page, pending) {
  if (!page) return;
  for (const message of (page.topics ?? page).items)
    applyNewerEdit(message, pending.get(message.id));
  if (page.root) applyNewerEdit(page.root, pending.get(page.root.id));
}

// A read can already have captured the old text of a message we haven't loaded yet.
// Keep edits for that request only. Navigation and errors release its buffer too.
/** @param {Chat} chat @param {string} path @param {{signal?: AbortSignal,transcript?: string}} [options] */
export async function readTranscript({ state, api }, path, options = {}) {
  const { reads } = state.edits;
  /** @type {Map<string,Edit>} */
  const pending = new Map();
  reads.add(pending);
  try {
    const result = await api(path, options);
    if (pending.size) {
      if (options.transcript) {
        mergeEdits(result.transcript?.feed, pending);
        mergeEdits(result.transcript?.branch, pending);
      } else mergeEdits(result, pending);
    }
    return result;
  } finally {
    reads.delete(pending);
  }
}

/** @param {Set<Map<string,Edit>>} reads @param {Edit} edit */
function rememberEdit(reads, edit) {
  for (const pending of reads) {
    const previous = pending.get(edit.id);
    if (!previous || previous.edited_at < edit.edited_at) pending.set(edit.id, edit);
  }
}

/** Closing an editor always repaints its row, even on cancel. Live updates
 * only repaint a pane if the changed message is actually in it.
 * @param {Chat} chat @param {Edit[]} edits @param {boolean} [live] */
export function applyEdits(chat, edits, live = false) {
  const {
    state: { feed, branch, edits: lane },
  } = chat;
  let main = !live,
    topic = !live;
  for (const edit of edits) {
    rememberEdit(lane.reads, edit);
    if (applyNewerEdit(feed.items.get(edit.id), edit)) main = true;
    const message = branch?.root.id === edit.id ? branch.root : branch?.items.get(edit.id);
    if (applyNewerEdit(message, edit)) topic = true;
    editThreadPreview(chat.state, edit);
  }
  if (main) renderFeed(chat);
  if (topic) renderBranch(chat);
}

/** @param {unknown} value */
const cursor = (value) => (typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null);

/**
 * After a sync has loaded the transcripts: the first snapshot only sets where edits start, as
 * what loaded is already current; a later one that moved reads the edits since.
 * @param {Chat} chat @param {Changes} snapshot
 */
export function refreshEdits(chat, snapshot) {
  const { state } = chat,
    lane = state.edits,
    target = cursor(snapshot.edits);
  if (target === null) return;
  if (lane.cursor === null) {
    lane.cursor = target;
    return;
  }
  if (target > lane.target) lane.target = target;
  if (lane.running || lane.cursor >= lane.target) return;
  lane.running = true;
  const epoch = state.epoch;
  void catchUp(chat, epoch)
    .catch((error) => {
      if (epoch === state.epoch) chat.actions.handleError(error);
    })
    .finally(() => {
      if (epoch === state.epoch) lane.running = false;
    });
}
/** @param {{ items: Edit[], has_more:boolean }} page */
function editPage(page) {
  return (
    typeof page.has_more === 'boolean' &&
    Array.isArray(page.items) &&
    page.items.every(
      (item) =>
        typeof item?.id === 'string' &&
        typeof item.content === 'string' &&
        typeof item.edited_at === 'string' &&
        Number.isFinite(Date.parse(item.edited_at)),
    )
  );
}

/** @param {{ items: Edit[], has_more:boolean, next_cursor: string }} page
 * @param {bigint} after @param {bigint} covered */
function editCursor(page, after, covered) {
  const next = cursor(page.next_cursor);
  if (
    next === null ||
    !editPage(page) ||
    (page.items.length ? next <= after : next !== after || page.has_more)
  )
    throw new Error('Couldn’t load the latest message edits. Try syncing again.');
  return page.has_more || next > covered ? next : covered;
}

/** Reads and applies every page of edits up to the latest snapshot's. @param {Chat} chat @param {number} epoch */
async function catchUp(chat, epoch) {
  const { state } = chat,
    lane = state.edits;
  while (lane.cursor !== null && lane.cursor < lane.target) {
    // A snapshot that arrives during this request can name an edit the response never saw.
    const covered = lane.target;
    const page = await chat.api(`/browser/edits?after=${lane.cursor}&limit=100`);
    if (epoch !== state.epoch) return;
    const next = editCursor(page, lane.cursor, covered);
    if (page.items.length) applyEdits(chat, page.items, true);
    lane.cursor = next;
  }
}

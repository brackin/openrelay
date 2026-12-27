// @ts-check
// Keeping edited messages current. The edits counter of /browser/changes advances when a sender
// edits a message; the chat then reads /browser/edits after the last edit it applied and puts each
// message's new text and edited_at into the loaded transcripts, wherever the message shows: the
// conversation, the open reply thread and that thread's root. Messages not loaded need nothing:
// they arrive current when they load. A save from this page is applied the same way.
/** @import { Changes, Chat } from './chat-state.js' */
import { renderBranch, renderFeed } from './chat-transcript.js';

/** @typedef {{ id: string, content: unknown, edited_at: string }} Edit */

/**
 * Puts the edits into every loaded copy of their messages, then renders the transcripts. With no
 * edits it still renders, so a row kept while its editor was open catches up.
 * @param {Chat} chat @param {Edit[]} edits
 */
export function applyEdits(chat, edits) {
  const { state } = chat;
  for (const { id, content, edited_at } of edits)
    for (const message of [
      state.feed.items.get(id),
      state.branch?.items.get(id),
      state.branch?.root.id === id ? state.branch.root : null,
    ])
      if (message && (!message.edited_at || message.edited_at < edited_at))
        Object.assign(message, { content, edited_at });
  renderFeed(chat);
  renderBranch(chat);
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
    if (page.items.length) applyEdits(chat, page.items);
    lane.cursor = next;
  }
}

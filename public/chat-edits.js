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
      if (message) Object.assign(message, { content, edited_at });
  renderFeed(chat);
  renderBranch(chat);
}

/** @param {unknown} value */
const cursor = (value) => (typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null);

/**
 * After a sync has loaded the transcripts: the first snapshot only sets where edits start, as
 * what loaded is already current; a later one that moved reads the edits since.
 * @param {Chat} chat @param {Changes | null} snapshot
 */
export function refreshEdits(chat, snapshot) {
  const { state } = chat,
    lane = state.edits,
    target = cursor(snapshot?.edits);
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
/** Reads and applies every page of edits up to the latest snapshot's. @param {Chat} chat @param {number} epoch */
async function catchUp(chat, epoch) {
  const { state } = chat,
    lane = state.edits;
  while (lane.cursor !== null && lane.cursor < lane.target) {
    const page = await chat.api(`/browser/edits?after=${lane.cursor}&limit=100`);
    if (epoch !== state.epoch) return;
    if (page.items.length) applyEdits(chat, page.items);
    const next = cursor(page.next_cursor) ?? lane.target;
    if (page.has_more && next <= lane.cursor) return;
    // The last page covers every edit so far, so the cursor can rest at the snapshot's.
    lane.cursor = page.has_more || next > lane.target ? next : lane.target;
  }
}

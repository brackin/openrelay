// @ts-check
// Closing a reply thread as complete. Only the owner sees the button; the server refuses anyone
// else. While a thread is closed its composer gives way to a note (with Reopen for the owner), and
// its root in the conversation is marked Closed.
/** @import { Chat } from './chat-state.js' */
import { $ } from '../shared/dom.js';

/** Whether the open thread is closed. @param {Chat} chat */
export const isClosed = ({ state }) => Boolean(state.branch?.root.closed_at);
/** A message carries closed_at only while its thread is closed. @param {{ closed_at?: string }} message @param {string | null | undefined} closedAt */
export function setClosedAt(message, closedAt) {
  if (closedAt) message.closed_at = closedAt;
  else delete message.closed_at;
}

/**
 * Shows the close button, the Closed chip and the closed note for the open thread, and hides the
 * composer while it is closed. Returns whether replies can be written.
 * @param {Chat} chat @param {boolean} writable Whether the viewer may reply at all.
 */
export function renderThreadClosing(chat, writable) {
  const { state } = chat,
    owner = state.me?.kind === 'owner',
    loaded = Boolean(state.branch?.loaded),
    closed = isClosed(chat);
  $('#topic-finish').hidden = !owner || !loaded || closed;
  $('#topic-closed-chip').hidden = !closed;
  $('#topic-closed-note').hidden = !closed;
  $('#topic-reopen').hidden = !owner;
  return writable && !closed;
}

/** Records the thread's new state everywhere it shows: the panel and the root's row. @param {Chat} chat @param {string} rootId @param {string | null} closedAt */
function remember(chat, rootId, closedAt) {
  const { state } = chat;
  for (const message of [state.branch?.root, state.feed.items.get(rootId)]) {
    if (message?.id === rootId) setClosedAt(message, closedAt);
  }
  chat.actions.renderThreadState(rootId);
}

/** @param {Chat} chat @param {boolean} closed */
async function setClosed(chat, closed) {
  const rootId = chat.state.branch?.root.id;
  if (!rootId) return;
  const button = /** @type {HTMLButtonElement} */ ($(closed ? '#topic-finish' : '#topic-reopen'));
  button.disabled = true;
  try {
    const result = await chat.api(`/topics/${encodeURIComponent(rootId)}/closed`, {
      method: 'PUT',
      expected: chat.state.branch?.root.topic_revision,
      data: { closed },
    });
    // Focus follows only while the reader is still at the button of this thread.
    const focused = document.activeElement,
      waiting = focused === button || focused === document.body;
    if (
      chat.state.branch?.root.id === rootId &&
      chat.state.branch.root.topic_revision !== undefined
    )
      chat.state.branch.root.topic_revision++;
    remember(chat, rootId, result.closed_at);
    if (waiting && chat.state.branch?.root.id === rootId)
      $(closed ? '#topic-reopen' : '#topic-message').focus({ preventScroll: true });
  } catch (error) {
    chat.actions.handleError(error);
  } finally {
    button.disabled = false;
  }
}

/** @param {Chat} chat */
export function wireThreadClosing(chat) {
  $('#topic-finish').addEventListener('click', () => void setClosed(chat, true));
  $('#topic-reopen').addEventListener('click', () => void setClosed(chat, false));
}

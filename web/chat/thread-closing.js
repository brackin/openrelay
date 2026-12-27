// @ts-check
// Closing a reply thread as complete. Only the owner sees the button; the server refuses anyone
// else. While a thread is closed its composer gives way to a note (with Reopen for the owner), and
// its root in the conversation is marked Closed.
/** @import { Chat } from './chat-state.js' */
import { $ } from '../shared/dom.js';

/** Whether the open thread is closed. @param {Chat} chat */
export const isClosed = ({ state }) => Boolean(state.branch?.root.closed_at);
/** Apply the timestamp and the owner's write precondition as one snapshot.
 * @param {{closed_at?:string,topic_revision?:number}} message
 * @param {{closed_at?:string|null,topic_revision?:number}} snapshot */
export function applyClosure(message, snapshot) {
  if ((snapshot.topic_revision ?? -1) < (message.topic_revision ?? -1)) return false;
  if (snapshot.topic_revision !== undefined) message.topic_revision = snapshot.topic_revision;
  if (snapshot.closed_at) message.closed_at = snapshot.closed_at;
  else delete message.closed_at;
  return true;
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

/** Records the thread's new state everywhere it shows: the panel and the root's row. @param {Chat} chat @param {string} rootId @param {{closed_at?:string|null,topic_revision?:number}} snapshot */
function remember(chat, rootId, snapshot) {
  const { state } = chat;
  for (const message of [state.branch?.root, state.feed.items.get(rootId)]) {
    if (message?.id === rootId) applyClosure(message, snapshot);
  }
  chat.actions.renderThreadState(rootId);
}

/**
 * @param {Chat} chat
 * @param {{closed_at?:string|null,topic_revision?:number}} result
 * @param {{rootId:string,button: HTMLButtonElement,closed:boolean}} change
 */
function showClosure(chat, result, { rootId, button, closed }) {
  // Focus follows only while the reader is still at the button of this thread.
  const focused = document.activeElement,
    waiting = focused === button || focused === document.body;
  remember(chat, rootId, result);
  if (waiting && chat.state.branch?.root.id === rootId)
    $(closed ? '#topic-reopen' : '#topic-message').focus({ preventScroll: true });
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
    showClosure(chat, result, { rootId, button, closed });
  } catch (error) {
    if (error.code === 'version_conflict' && chat.state.branch?.root.id === rootId)
      await chat.actions.refreshThreadState().catch(chat.actions.handleError);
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

// @ts-check
// Closing a reply thread as complete. Only the owner sees the button; the server refuses anyone
// else. While a thread is closed its composer gives way to a note (with Reopen for the owner), and
// its root in the conversation is marked Closed.
/** @import { Chat } from './chat-state.js' */
/** @import { TopicStatus } from '../types.js' */
/** @typedef {Partial<Pick<TopicStatus,'closed_at'|'topic_revision'>>} Closure */
/** What the server reports, where null means open. @typedef {Omit<Closure,'closed_at'> & {closed_at?:string|null}} ClosureSnapshot */
import { $ } from '../shared/dom.js';

/** Whether the open thread is closed. @param {Chat} chat */
export const isClosed = ({ state }) => Boolean(state.branch?.root.closed_at);
/** Apply the timestamp and the owner's write precondition as one snapshot.
 * @param {Closure} message
 * @param {ClosureSnapshot} snapshot */
export function applyClosure(message, snapshot) {
  if ((snapshot.topic_revision ?? -1) < (message.topic_revision ?? -1)) return false;
  if (snapshot.topic_revision !== undefined) message.topic_revision = snapshot.topic_revision;
  if (snapshot.closed_at) message.closed_at = snapshot.closed_at;
  else delete message.closed_at;
  return true;
}

/** Buttons are shared by every topic, but a pending change belongs to just one of them.
 * @param {Chat} chat */
function updateButtons({ state }) {
  const busy = !!state.branch && state.closingTopics.has(state.branch.root.id);
  $('button#topic-finish').disabled = $('button#topic-reopen').disabled = busy;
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
  updateButtons(chat);
  $('#topic-finish').hidden = !owner || !loaded || closed;
  $('#topic-closed-chip').hidden = !closed;
  $('#topic-closed-note').hidden = !closed;
  $('#topic-reopen').hidden = !owner;
  return writable && !closed;
}

/** Records the thread's new state everywhere it shows: the panel and the root's row. @param {Chat} chat @param {string} rootId @param {ClosureSnapshot} snapshot */
function remember(chat, rootId, snapshot) {
  const { state } = chat;
  for (const message of [state.branch?.root, state.feed.items.get(rootId)]) {
    if (message?.id === rootId) applyClosure(message, snapshot);
  }
  chat.actions.renderThreadState(rootId);
}

/**
 * @param {Chat} chat
 * @param {ClosureSnapshot} result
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

/** @param {Chat} chat @param {string} rootId @param {import('../shared/api-client.js').ApiError} error */
async function reportClosureError(chat, rootId, error) {
  const { epoch, branch } = chat.state;
  if (error.code === 'version_conflict' && branch?.root.id === rootId) {
    try {
      await chat.actions.refreshThreadState();
    } catch (reason) {
      error = reason;
    }
  }
  if (chat.state.epoch === epoch) chat.actions.handleError(error);
}

/** @param {Chat} chat @param {boolean} closed */
async function setClosed(chat, closed) {
  const { state } = chat;
  const { closingTopics, branch } = state;
  if (!branch || closingTopics.has(branch.root.id)) return;
  const rootId = branch.root.id;
  const button = closed ? $('button#topic-finish') : $('button#topic-reopen');
  closingTopics.add(rootId);
  updateButtons(chat);
  let result;
  try {
    result = await chat.api(`/topics/${encodeURIComponent(rootId)}/closed`, {
      method: 'PUT',
      expected: branch.root.topic_revision,
      data: { closed },
    });
    if (!matchesClosure(result, rootId, closed))
      throw new Error(
        'Couldn’t confirm the thread change. Refresh the thread before trying again.',
      );
  } catch (error) {
    if (state.closingTopics === closingTopics) await reportClosureError(chat, rootId, error);
    return;
  } finally {
    closingTopics.delete(rootId);
    if (state.closingTopics === closingTopics) updateButtons(chat);
  }
  if (state.closingTopics === closingTopics) showClosure(chat, result, { rootId, button, closed });
}

/** @param {{topic_root_id:string, topic_revision:number, closed:boolean, closed_at:string|null}} result
 * @param {string} rootId @param {boolean} closed */
function matchesClosure(result, rootId, closed) {
  return (
    result.topic_root_id === rootId &&
    result.closed === closed &&
    Number.isSafeInteger(result.topic_revision) &&
    result.topic_revision >= 0 &&
    (closed
      ? typeof result.closed_at === 'string' && !!result.closed_at
      : result.closed_at === null)
  );
}

/** @param {Chat} chat */
export function wireThreadClosing(chat) {
  $('#topic-finish').addEventListener('click', () => void setClosed(chat, true));
  $('#topic-reopen').addEventListener('click', () => void setClosed(chat, false));
}

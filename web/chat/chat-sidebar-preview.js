// @ts-check
// Conversation-list summaries use only the last message already in the sidebar response.
/** @import { Message, Thread } from '../types.js' */
/** @import { ChatState } from './chat-state.js' */
/** @import { Edit } from './chat-edits.js' */
import { $, el } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { actionSelector } from './chat-dom.js';
import { contentPreview, isMember, jsonKind } from './chat-people.js';
import { applyNewerEdit } from './paged-feed.js';

/** @param {Thread} thread @param {boolean} observer */
function previewText(thread, observer) {
  if (observer) return 'View conversation';
  const message = thread.last_message;
  if (!message) return thread.last_message_seq ? 'View conversation' : 'No messages yet';
  if (message.type === 'json' && jsonKind(message) !== 'task') return 'Shared data';
  return contentPreview(message).slice(0, 100);
}

// The same activity page is painted again on every navigation and unread update.
// Format each timestamp once until the local day changes or a new page replaces it.
/** @type {WeakMap<Message, {day: string, label: string}>} */
const times = new WeakMap();
/** @param {Message} message */
function previewTime(message) {
  const day = new Date().toDateString();
  const saved = times.get(message);
  if (saved?.day === day) return saved.label;
  const label = messageTime(message.created_at);
  times.set(message, { day, label });
  return label;
}

// Keep the tooltip, accessible name and phone preview in sync, including after an edit.
/** @param {HTMLElement} button @param {Thread} thread @param {boolean} observer */
export function paintThreadPreview(button, thread, observer) {
  const copy = $('.thread-copy', button),
    name = $('strong', copy),
    text = previewText(thread, observer);
  button.title = text;
  name.title = name.textContent + '\n' + text;
  const preview = $('.thread-preview', copy) || el('span', 'thread-preview');
  preview.textContent = text;
  if (!preview.parentElement) copy.append(preview);
  const when = $('.thread-time', copy);
  const message = thread.last_message;
  if (observer || !message?.created_at) when?.remove();
  else if (!when)
    copy.append(
      el('time', { class: 'thread-time', datetime: message.created_at }, previewTime(message)),
    );
}

/** @param {ChatState} state @param {string} id */
function loadedMessage(state, id) {
  return state.feed.items.get(id) ?? state.branch?.items.get(id);
}
// The list knows the latest sequence, while a live edit only names the message and
// conversation. If it isn't loaded, drop the possibly stale text until the next list page.
/** @param {ChatState} state @param {Edit} edit */
export function editThreadPreview(state, edit) {
  const loaded = loadedMessage(state, edit.id);
  const thread = state.threads.get(edit.thread_id || loaded?.thread_id);
  if (!thread?.last_message || !isMember(state, thread)) return;
  if (loaded && loaded.seq !== thread.last_message_seq) return;
  if (loaded) applyNewerEdit(thread.last_message, edit);
  else delete thread.last_message;
  const button = $(actionSelector('thread', thread.id), $('#sidebar'));
  if (button) paintThreadPreview(button, thread, false);
}

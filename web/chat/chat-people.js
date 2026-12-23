// @ts-check
// People and conversations as the chat shows them: the roster, names, conversation titles,
// membership and who a message can notify, avatars, times, and a message's text and preview.
// Everything here reads the roster in state and changes nothing but absorbPeople's merge.
/** @import { Message, Person, Thread } from '../types.js' */
/** @import { ChatState, PaneName } from './chat-state.js' */
import { messageTextPreview } from '../messages/message-formatting.js';
import { profileIcon } from './conversation-view.js';
import { clockTime } from '../shared/time.js';
import { el } from '../shared/dom.js';
import { PANES, sharedChannel } from './chat-state.js';

export const WIKI_CARD = 'Shared a Wiki page (the Wiki has been removed)';
/** @param {Partial<Message> | null | undefined} message */
export function contentText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (message.type === 'artifact')
    return String(message.content?.name || message.content?.url || 'Attachment');
  if (wikiCard(message)) return WIKI_CARD;
  return JSON.stringify(message.content, null, 2) ?? '';
}
// The kind of a JSON message, such as 'task'.
/** @param {Partial<Message> | null | undefined} message */
export function jsonKind(message) {
  return message?.type === 'json' ? message.content?.kind : undefined;
}
// A card the removed Wiki posted, in exactly its shape. Other JSON of kind 'page' shows as JSON.
// The server's notification preview recognizes the same shape.
/** @param {Partial<Message> | null | undefined} message */
export function wikiCard(message) {
  const page = jsonKind(message) === 'page' ? message?.content.page_id : null;
  return typeof page === 'string' && /^pag_[A-Za-z0-9_-]{1,76}$/.test(page);
}
/** @param {number} count @param {string} one @param {string} many */
export function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}
/** @param {Partial<Message> | null | undefined} message */
export function contentPreview(message) {
  if (jsonKind(message) === 'task') return 'Shared a task';
  const text = contentText(message);
  return message?.type === 'text' ? messageTextPreview(text) : text;
}
/** @param {Thread | null | undefined} thread @returns {Person[]} */
export function members(thread) {
  return thread?.members || thread?.participants || [];
}
// Merges partial person records into the roster by ID.
/** @param {ChatState} state @param {Person[]} people */
export function absorbPeople(state, people = []) {
  for (const person of people)
    if (person?.id) state.people.set(person.id, { ...state.people.get(person.id), ...person });
}
/** @param {ChatState} state @param {string | null | undefined} id */
export function personName(state, id) {
  return (
    state.people.get(/** @type {string} A missing ID finds no one. */ (id))?.name ||
    'Unknown participant'
  );
}
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function isMember(state, thread) {
  return members(thread).some((person) => person.id === state.me?.id);
}
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function title(state, thread) {
  const channel = sharedChannel(thread?.id);
  if (channel) return channel.name;
  const participants = members(thread);
  if (thread?.kind === 'direct') {
    const own = isMember(state, thread);
    return (
      participants
        .filter((p) => !own || p.id !== /** @type {Person} A member is signed in. */ (state.me).id)
        .map((p) => p.name)
        .join(' & ') ||
      thread.title ||
      'Direct message'
    );
  }
  return thread?.title || 'Conversation';
}
/** @param {ChatState} state @param {string} name @param {string} id */
export function avatar(state, name, id) {
  const person = state.people.get(id);
  return profileIcon({ ...person, name, id }, { images: Boolean(person) });
}
// The pane's conversation: the reply thread's for 'topic', else the open one, else Team.
/** @param {ChatState} state @param {PaneName} [prefix] */
export function selectedThread(state, prefix = 'main') {
  return PANES[prefix].thread(state) || state.team;
}
// Active members other than me, who a message can notify.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function recipients(state, thread) {
  return members(thread).filter(
    (person) => person.id !== state.me?.id && person.active !== 0 && person.active !== false,
  );
}
// Whether I can write in a conversation: any I can see except someone else's DM.
/** @param {ChatState} state @param {Thread | null | undefined} thread @returns {boolean} */
export function canCompose(state, thread) {
  return (
    /** @type {boolean} No conversation reads as false. */ (
      thread && (thread.kind !== 'direct' || isMember(state, thread))
    )
  );
}
/** @param {string | undefined} value */
export function timeElement(value) {
  const element = el('time'),
    date = new Date(/** @type {string} An invalid date shows no time. */ (value));
  if (!Number.isFinite(date.getTime())) return element;
  element.dateTime = date.toISOString();
  element.title = date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
  element.setAttribute('aria-label', element.title);
  element.textContent = clockTime(date);
  return element;
}

/** Match the message API without altering whitespace or joiners in valid text.
 * @param {string} text */
export function hasVisibleText(text) {
  return /[^\s\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u.test(text);
}

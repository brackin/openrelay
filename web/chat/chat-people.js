// @ts-check
// People and conversations as the chat shows them: the roster, names, conversation titles,
// membership and who a message can notify, avatars, times, and a message's text and preview.
// Only absorbPeople and absorbThread write to the chat's directories.
/** @import { Message, Person, Thread } from '../types.js' */
/** @import { ChatState, PaneName } from './chat-state.js' */
import { messageTextPreview } from '../messages/message-formatting.js';
import { profileIcon } from './conversation-view.js';
import { clockTime } from '../shared/time.js';
import { el } from '../shared/dom.js';
import { PANES, sharedChannel } from './chat-state.js';

/** @param {unknown} value @returns {Record<string, unknown> | null} */
const contentRecord = (value) =>
  value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : null;

/** @param {Partial<Message> | null | undefined} message */
export function contentText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (message.type === 'artifact') {
    const artifact = contentRecord(message.content);
    const label = artifact?.name || artifact?.url;
    return typeof label === 'string' ? label : 'Attachment';
  }
  return JSON.stringify(message.content, null, 2) ?? '';
}
// The kind of a JSON message, such as 'task'.
/** @param {Partial<Message> | null | undefined} message */
export function jsonKind(message) {
  return message?.type === 'json' ? contentRecord(message.content)?.kind : undefined;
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
// A viewer outside a direct conversation sees all its participants.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function otherMembers(state, thread) {
  return members(thread).filter((person) => person.id !== state.me?.id);
}
// Roster reads must never fetch message bodies.
/** @param {string} id */
export const threadMetadataPath = (id) => `/threads/${encodeURIComponent(id)}?metadata_only=1`;

// Merges partial person records into the roster by ID.
/** @param {ChatState} state @param {Person[]} people */
export function absorbPeople(state, people = []) {
  for (const person of people)
    if (person?.id) state.people.set(person.id, { ...state.people.get(person.id), ...person });
}
// Store thread metadata and its partial roster together. Navigation keys a response by the requested ID.
/** @param {ChatState} state @param {Thread} thread @param {string} [id] */
export function absorbThread(state, thread, id = thread.id) {
  state.threads.set(id, thread);
  absorbPeople(state, members(thread));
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
  if (thread?.kind === 'direct') {
    return (
      otherMembers(state, thread)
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
  return profileIcon({ ...state.people.get(id), name, id });
}
// The pane's conversation: the reply thread's for 'topic', else the open one, else Team.
/** @param {ChatState} state @param {PaneName} [prefix] */
export function selectedThread(state, prefix = 'main') {
  return PANES[prefix].thread(state) || state.threads.get('thr_team');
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
/** Sends and edits share the API's 16 KiB text limit. @param {string} text */
export const messageTooLong = (text) => new TextEncoder().encode(text).length > 16384;

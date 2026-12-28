// @ts-check
// People and conversations as the chat shows them: the roster, names, conversation titles,
// membership and who a message can notify, avatars, times, and a message's text and preview.
// Only absorbPeople and absorbThread write to the chat's directories.
/** @import { Message, Person, Thread } from '../types.js' */
/** @import { ChatState, PaneName } from './chat-state.js' */
import { isRecord } from '../shared/api-client.js';
import { messageTextPreview } from '../messages/message-formatting.js';
import { profileIcon } from './conversation-view.js';
import { clockTime } from '../shared/time.js';
import { el } from '../shared/dom.js';
import { PANES, TEAM_THREAD_ID } from './chat-state.js';

/** @param {Partial<Message> | null | undefined} message */
export function contentText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (message.type === 'artifact') {
    const artifact = isRecord(message.content) ? message.content : null;
    const label = artifact?.name || artifact?.url;
    return typeof label === 'string' ? label : 'Attachment';
  }
  return JSON.stringify(message.content, null, 2) ?? '';
}
// The kind of a JSON message, such as 'task'.
/** @param {Partial<Message> | null | undefined} message */
export function jsonKind(message) {
  return message?.type === 'json' && isRecord(message.content) ? message.content.kind : undefined;
}
/** @param {number} count @param {string} one @param {string} many */
export function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}
// Previewing formatted text builds a fragment. Reuse it as plain text while a
// row is loaded, including across keystrokes and updates to unrelated messages.
/** @type {WeakMap<Partial<Message>, {source: string, text: string}>} */
const previews = new WeakMap();
/** @param {Partial<Message> | null | undefined} message */
export function contentPreview(message) {
  if (jsonKind(message) === 'task') return 'Shared a task';
  const source = contentText(message);
  if (message?.type !== 'text') return source;
  const saved = previews.get(message);
  if (saved?.source === source) return saved.text;
  const text = messageTextPreview(source);
  previews.set(message, { source, text });
  return text;
}
/** @param {Thread | null | undefined} thread @returns {Person[]} */
export function members(thread) {
  return thread?.members || thread?.participants || [];
}
// Conversations decide who belongs. The directory can already have a newer
// name, avatar or active state for someone on that list.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function currentMembers(state, thread) {
  return members(thread).map((person) => state.people.get(person.id) ?? person);
}
// A viewer outside a direct conversation sees all its participants.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function otherMembers(state, thread) {
  return currentMembers(state, thread).filter((person) => person.id !== state.me?.id);
}
// Roster reads must never fetch message bodies.
/** @param {string} id */
export const threadMetadataPath = (id) => `/threads/${encodeURIComponent(id)}?metadata_only=1`;

// Merges partial person records into the roster by ID.
/** @param {ChatState} state @param {Person[]} people */
export function absorbPeople(state, people = []) {
  for (const person of people) {
    if (!person?.id) continue;
    const saved = state.people.get(person.id);
    // Activity pages only carry unversioned participant summaries. Use those
    // until a full profile arrives, never to roll one back.
    if (saved?.revision !== undefined && (person.revision ?? -1) < saved.revision) continue;
    state.people.set(person.id, { ...saved, ...person });
  }
}
// Store thread metadata and its partial roster together. Navigation keys a response by the requested ID.
/** @param {ChatState} state @param {Thread} thread @param {string} [id] */
export function absorbThread(state, thread, id = thread.id) {
  // History and roster reads omit the list preview. Keep it only for the same
  // latest message while this identity still belongs to this conversation.
  const previous = state.threads.get(id);
  if (
    thread.last_message === undefined &&
    thread.last_message_seq &&
    thread.last_message_seq === previous?.last_message_seq &&
    previous.last_message &&
    isMember(state, previous) &&
    isMember(state, thread)
  )
    thread = { ...thread, last_message: previous.last_message };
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
  if (thread?.id === TEAM_THREAD_ID) return 'Team';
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
  return PANES[prefix].thread(state) || state.threads.get(TEAM_THREAD_ID);
}
// Active members other than me, who a message can notify.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
export function recipients(state, thread) {
  return otherMembers(state, thread).filter(
    (person) => person.active !== 0 && person.active !== false,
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

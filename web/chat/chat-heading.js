// @ts-check
// Conversation and thread headings, their member lists and loading states.
/** @import { Branch, Chat, ChatState } from './chat-state.js' */
import { $, setPageTitle, setText } from '../shared/dom.js';
import { customChannel, isChannel, TEAM_THREAD_ID, viewingChat } from './chat-state.js';
import {
  canCompose,
  contentPreview,
  currentMembers,
  personName,
  plural,
  selectedThread,
  title,
} from './chat-people.js';
import { ownerPeer, paintReceivingHeading, personAvatar } from './chat-presence.js';
import { renderQuestionBanners } from '../inbox/owner-questions.js';
import { renderComposer } from './chat-composer.js';

// The conversation's kind as its heading names it.
/** @param {import('../types.js').Thread} thread */
function kindLabel(thread) {
  if (customChannel(thread.id)) return 'Channel';
  return thread.id === TEAM_THREAD_ID
    ? 'Shared channel'
    : thread.kind === 'direct'
      ? 'Direct message'
      : 'Group chat';
}
// A conversation the page does not know yet has a blank heading while it loads, never another
// conversation's, and no composer until its kind says whether one may send.
export function blankHeading() {
  for (const id of ['#thread-title', '#thread-members', '#thread-kind', '#thread-summary'])
    $(id).textContent = '';
  $('#thread-title').classList.remove('is-channel');
  $('#thread-receiving').hidden = true;
  $('#thread-receiving').removeAttribute('href');
  $('#channel-options').hidden = true;
  $('#thread-people').hidden = true;
  $('#thread-avatars').replaceChildren();
  $('#thread-member-count').textContent = '';
  $('#thread-member-count').removeAttribute('aria-label');
  $('#thread-people').removeAttribute('title');
  $('#main-composer').hidden = true;
  $('#observer-note').hidden = true;
}
/** @param {ChatState} state */
const unknownSelection = (state) => Boolean(state.selected) && !state.threads.has(state.selected);
// The open conversation's heading and main composer. While it loads, the composer stays in place
// and ready, so nothing jumps when its messages arrive; the observer note waits.
/** @param {Chat} chat */
export function renderHeading(chat, { loading = false } = {}) {
  const { state } = chat;
  if (unknownSelection(state)) {
    blankHeading();
    return;
  }
  const thread = selectedThread(state);
  if (!thread) return;
  const channel = isChannel(thread.id),
    label = title(state, thread),
    kind = kindLabel(thread),
    writable = canCompose(state, thread);
  const participants = currentMembers(state, thread),
    names = participants.map((p) => p.name),
    count = plural(participants.length, 'member', 'members');
  $('#channel-options').hidden = !customChannel(thread.id);
  $('#thread-title').textContent = label;
  $('#thread-title').classList.toggle('is-channel', Boolean(channel));
  $('#thread-members').textContent = names.join(' · ');
  $('#thread-kind').textContent = kind;
  // A phone shows "4 members · Shared channel" under the title in place of the member stack.
  $('#thread-summary').textContent = count + ' · ' + kind;
  const oneToOne = ownerPeer(state);
  $('#thread-people').hidden = Boolean(oneToOne);
  $('#thread-avatars').replaceChildren(
    ...(oneToOne ? [] : participants.slice(0, 4).map((person) => personAvatar(state, person.id))),
  );
  $('#thread-people').title = names.join(', ');
  $('#thread-member-count').textContent = String(participants.length);
  $('#thread-member-count').setAttribute('aria-label', count);
  $('#main-composer').hidden = !writable;
  $('#observer-note').hidden = loading || writable;
  const prompt = channel ? 'Message #' + label : 'Message ' + label + '…';
  $('#main-message-label').textContent = 'Message ' + label;
  $('textarea#main-message').placeholder = prompt;
  paintReceivingHeading(state);
  renderQuestionBanners(chat);
  if (viewingChat(state)) setPageTitle(label + ' · Relay');
  renderComposer(chat, 'main');
}
// Both the loading and loaded header name the destination channel. A late
// load must not leave the previous discussion's subject or count on screen.
/** @param {ChatState} state @param {Branch} [branch] */
export function renderTopicHeading(state, branch) {
  const name = title(state, selectedThread(state, 'topic'));
  const subject = branch
    ? contentPreview(branch.root).trim().split(/\r?\n/, 1)[0]
    : 'Loading original message…';
  setText($('#topic-channel'), 'In ' + name);
  setText($('#topic-back-label'), 'Back to ' + name);
  $('#close-topic').title = 'Back to ' + name;
  setText($('#topic-context-name'), branch ? personName(state, branch.root.sender_id) : '');
  setText($('#topic-context-text'), subject.slice(0, 180) || 'Thread');
  $('button#topic-context').disabled = !branch?.loaded;
  if (!branch) setText($('#topic-reply-count'), 'Replies');
}

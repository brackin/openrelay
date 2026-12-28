// @ts-check
// One message as the transcripts show it: its row (sender, time, edited, receipts, content,
// reactions and the Create task and Edit actions), reused while nothing it shows has changed or
// while it is being edited, and the reply-count button under a channel message.
/** @import { Message, Thread } from '../types.js' */
/** @import { Chat } from './chat-state.js' */
import { messageTime } from '../shared/time.js';
import { chooseReply } from './chat-composer.js';
import { draftLabel } from './chat-drafts.js';
import { collapseLong } from '../messages/message-collapse.js';
import { renderMessageMedia } from '../messages/message-media.js';
import { taskIcon } from '../tasks/task-cards.js';
import { $, el, button, icon } from '../shared/dom.js';
import {
  avatar,
  canCompose,
  contentText,
  isMember,
  jsonKind,
  personName,
  plural,
  timeElement,
} from './chat-people.js';
import { personAvatar } from './chat-presence.js';
import { actionButton, focusMark, restoreFocus, setDraftLabel } from './chat-dom.js';
import { editButton, canEdit, editedLabel, isEditing } from '../messages/message-editing.js';

// Recipient IDs control delivery. A name typed in the body can be just a reference.
/** @param {Chat} chat @param {Message} message */
function notificationLabel({ state }, message) {
  if (!message.mentions?.length || state.threads.get(message.thread_id)?.kind === 'direct')
    return '';
  if (message.notify === 'all') return 'To everyone';
  const people = message.mentions.map((id) =>
    id === state.me?.id ? 'you' : personName(state, id),
  );
  return 'To ' + people.join(', ');
}
// Sender, time, whether it was edited, and read receipts.
/** @param {Chat} chat @param {Message} message */
function messageMeta(chat, message) {
  const { state, receipts } = chat;
  const meta = el('div', 'message-meta'),
    name = personName(state, message.sender_id);
  meta.append(el('strong', '', name));
  meta.append(timeElement(message.created_at), ...editedLabel(message));
  const label = notificationLabel(chat, message);
  if (label) meta.append(el('span', { class: 'message-notified', title: label }, label));
  meta.append(receipts.element(message));
  return meta;
}
/** @param {Chat['tasks']} tasks @param {Message} message @param {Thread} thread */
function taskButton(tasks, message, thread) {
  const open = () =>
    tasks.openCreate(
      {
        thread_id: message.thread_id,
        source_message_id: message.id,
        post_to_chat:
          thread.kind === 'direct'
            ? {}
            : { reply_to: message.topic_root_id || message.reply_to || message.id },
      },
      control,
    );
  const control = button(
    '',
    {
      'aria-label': 'Create task from message',
    },
    open,
  );
  control.append(taskIcon(), el('span', '', 'Create task'));
  return control;
}
// The hover toolbar and touch bar use the same actions. Without a reaction toolbar,
// Create task and Edit appear inline with their labels. Reply remains icon-only.
/** @param {Chat} chat @param {Message} message */
function messageActions(chat, message) {
  const { state, reactions, tasks } = chat;
  const thread = state.threads.get(message.thread_id);
  const actions = reactions.element(message, { writable: isMember(state, thread) });
  const toolbar = actions.querySelector('.reaction-tools');
  /** @param {'task'|'reply'|'edit'} kind @param {string} tip @param {(desktop: boolean) => HTMLButtonElement} make */
  function add(kind, tip, make) {
    const touch = make(false);
    touch.classList.add('message-action');
    if (toolbar || kind === 'reply') {
      const desktop = make(true);
      desktop.classList.add(
        'message-action',
        'message-action-desktop',
        'message-' + kind + '-desktop',
      );
      desktop.dataset.tip = tip;
      (toolbar ?? actions).append(desktop);
      touch.classList.add('message-action-touch', 'message-' + kind + '-touch');
    }
    if (kind === 'reply') touch.dataset.tip = tip;
    else {
      toolbar?.setAttribute('aria-label', 'Message actions');
      if (!toolbar || kind === 'task') touch.title = touch.getAttribute('aria-label') || tip;
    }
    actions.append(touch);
  }
  if (thread && canCompose(state, thread)) {
    if (jsonKind(message) !== 'task') {
      add('task', 'Create task', () => taskButton(tasks, message, thread));
    }
    if (thread.kind === 'group' && message.topic_root_id && !state.branch?.root.closed_at) {
      add('reply', 'Reply to message', () => {
        const control = button(
          '',
          {
            'aria-label': 'Reply to ' + personName(state, message.sender_id),
          },
          () => chooseReply(chat, message),
        );
        control.append(icon('M10 5 3 12l7 7v-5c5 0 8 1 11 5 0-7-3-10-11-10Z'));
        return control;
      });
    }
  }
  if (canEdit(chat, message)) add('edit', 'Edit', (desktop) => editButton(chat, message, desktop));
  return actions;
}
/** @param {Chat} chat @param {Message} message */
function messageElement(chat, message) {
  const { state } = chat;
  const article = el('article', 'message');
  article.dataset.message = message.id;
  article.classList.toggle('is-edited', Boolean(message.edited_at));
  const body = el('div', 'message-body');
  const content = renderMessageMedia(message, contentText(message));
  if (content.classList.contains('message-text')) collapseLong(content, message.id);
  body.append(
    messageMeta(chat, message),
    chat.taskCards.decorate(message, content),
    messageActions(chat, message),
  );
  article.append(personAvatar(state, message.sender_id), body);
  return article;
}
// A message's row, reusing existing while everything the row shows is unchanged, or while its
// editor is open: closing the editor renders again.
/** @param {Chat} chat @param {Message} message @param {HTMLElement | null | undefined} existing */
export function messageView(chat, message, existing) {
  const { state, messageSignatures } = chat;
  if (existing && isEditing(existing)) return existing;
  const signature = JSON.stringify([
    message.sender_id,
    personName(state, message.sender_id),
    state.people.get(message.sender_id)?.kind,
    state.people.get(message.sender_id)?.avatar,
    message.type,
    message.content,
    message.created_at,
    message.edited_at,
    message.topic_root_id && state.branch?.root.closed_at,
    notificationLabel(chat, message),
    isMember(state, state.threads.get(message.thread_id)),
    state.me?.id,
  ]);
  if (existing && messageSignatures.get(existing) === signature) return existing;
  const element = messageElement(chat, message);
  messageSignatures.set(element, signature);
  return element;
}
// Who replied, as up to three avatars, else a thread icon once there are replies.
/** @param {Chat} chat @param {Message} message */
function replyPortraits({ state }, message) {
  const participants = Array.isArray(message.reply_participant_ids)
    ? [...new Set(message.reply_participant_ids)].filter((id) => typeof id === 'string').slice(0, 3)
    : [];
  if (participants.length) {
    const stack = el('span', { class: 'reply-avatar-stack', 'aria-hidden': 'true' });
    stack.append(
      ...participants.map((id) => {
        const name = personName(state, id);
        const element = avatar(state, name, id);
        element.dataset.personId = id;
        element.title = name;
        return element;
      }),
    );
    return stack;
  }
  const symbol = icon(
    'M5 3.5h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z',
    '0 0 20 20',
  );
  symbol.classList.add('thread-link-icon');
  return symbol;
}
/** @param {Chat} chat @param {Message} message @param {string} draft */
function topicReplyButton(chat, message, draft) {
  const count = Number(message.reply_count || 0);
  const label = count ? plural(count, 'reply', 'replies') : 'Reply';
  const control = actionButton(
    {
      text: '',
      action: 'open-topic',
      id: message.id,
      className: 'text-button reply-count',
    },
    (event) => {
      void chat.actions.openTopic(message.id, { focus: event.isTrusted && event.detail === 0 });
    },
  );
  if (count || draft) {
    control.classList.add('has-replies');
    control.append(replyPortraits(chat, message));
  } else {
    const symbol = icon('M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12Z');
    symbol.classList.add('reply-icon');
    control.append(symbol);
    control.dataset.tip = 'Reply in thread';
  }
  control.append(el('span', 'reply-count-label', label));
  setDraftLabel(control, draft);
  if (Number(message.unread_count) > 0 && count) {
    // The count covers the original as well as replies.
    const unread =
      plural(Number(message.unread_count), 'unread message', 'unread messages') + ' in this thread';
    control.append(
      el('span', { class: 'unread-badge', role: 'img', 'aria-label': unread, title: unread }),
    );
  }
  const last = count ? messageTime(message.last_activity, { includeYear: false }) : '';
  if (last) control.append(el('span', 'reply-last', 'Last reply ' + last));
  if (message.closed_at) control.append(el('span', 'reply-closed', 'Closed'));
  return control;
}
// Rebuilds a channel row's reply button when its counts or repliers changed, keeping focus on it.
/** @param {Chat} chat @param {HTMLElement} entry @param {Partial<Message>} message */
export function updateTopicActions(chat, entry, message) {
  const { state } = chat;
  const actions = $('.topic-actions', entry);
  const draft =
    state.branch?.root.id === message.id ? '' : draftLabel(state, 'topic:' + message.id);
  const signature = JSON.stringify([
    draft,
    message.reply_count || 0,
    message.unread_count || 0,
    message.last_activity || '',
    message.closed_at || '',
    (message.reply_participant_ids || []).map((id) => [
      id,
      personName(state, id),
      state.people.get(id)?.avatar,
    ]),
  ]);
  if (actions.dataset.signature === signature) return;
  const focus = focusMark(actions);
  const button = topicReplyButton(chat, /** @type {Message} A loaded row. */ (message), draft);
  entry.classList.toggle('no-replies', !button.classList.contains('has-replies'));
  actions.replaceChildren(button);
  actions.dataset.signature = signature;
  restoreFocus(actions, focus);
}
// A message row with its grouping: part of the same sender's run, or sent in the same minute.
/**
 * @param {Chat} chat @param {Message} message
 * @param {{ existing: HTMLElement | null | undefined, continuation: boolean, sameMinute: boolean }} row
 */
export function groupedView(chat, message, { existing, continuation, sameMinute }) {
  const element = messageView(chat, message, existing);
  element.classList.toggle('is-continuation', continuation);
  element.classList.toggle('is-same-minute', sameMinute);
  return element;
}
// On a phone, a message's actions and receipt show once it is tapped; the stylesheet also shows
// them for the message with focus. Tapping it again, or between messages, puts them away.
export function wireMessageReveal() {
  const phone = matchMedia('(pointer: coarse), (max-width: 720px)');
  for (const list of [$('#messages'), $('#topic-root'), $('#topic-messages')])
    list.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const row = reveal(list, event.target);
      if (row && phone.matches && list.id !== 'topic-root') keepToolsInView(list, row);
    });
}
// Moves the revealed state to the tapped message, or puts it away. A tap on a control inside a
// revealed message keeps it. Returns the newly revealed message.
/** @param {HTMLElement} list @param {Element} target */
function reveal(list, target) {
  const row = target.closest('.message'),
    shown = [...document.querySelectorAll('.message.is-revealed')];
  if (target.closest('.message-reply-touch')) {
    row?.classList.remove('is-revealed');
    return null;
  }
  if (row && shown.includes(row)) {
    if (!target.closest('button, a, input, textarea, select, summary, label'))
      row.classList.remove('is-revealed');
    return null;
  }
  for (const other of shown) other.classList.remove('is-revealed');
  if (!row || !list.contains(row)) return null;
  row.classList.add('is-revealed');
  return row;
}
// The actions float above the message, so one tapped at the top edge scrolls down just enough to
// show them.
/** @param {HTMLElement} list @param {Element} row */
function keepToolsInView(list, row) {
  const scroller = list.closest('.message-scroll, .topic-scroll'),
    entry = row.closest('.topic-entry') || row;
  if (!scroller) return;
  const top =
    entry.getBoundingClientRect().top +
    parseFloat(getComputedStyle(entry).getPropertyValue('--tools-top') || '0');
  const edge = scroller.getBoundingClientRect().top + 4;
  if (top < edge) scroller.scrollBy({ top: top - edge });
}

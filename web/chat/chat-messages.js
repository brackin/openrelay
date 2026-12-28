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
import { $, el, button, icon, reconcileChildren, setText } from '../shared/dom.js';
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
import { actionButton, setDraftLabel } from './chat-dom.js';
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
// Compare the displayed fields without serializing message text and avatar data on every sync.
/** @param {Chat} chat @param {Element} node @param {readonly unknown[]} fields */
function unchanged({ messageSignatures }, node, fields) {
  const previous = messageSignatures.get(node);
  return previous?.length === fields.length && previous.every((value, i) => value === fields[i]);
}
/** @param {Chat} chat @param {string} id */
function portraitFields({ state }, id) {
  return /** @type {const} */ ([id, personName(state, id), state.people.get(id)?.avatar]);
}
// A message's row, reusing existing while everything the row shows is unchanged, or while its
// editor is open: closing the editor renders again.
/** @param {Chat} chat @param {Message} message @param {HTMLElement | null | undefined} existing */
export function messageView(chat, message, existing) {
  const { state, messageSignatures } = chat;
  if (existing && isEditing(existing)) return existing;
  const signature = [
    ...portraitFields(chat, message.sender_id),
    state.people.get(message.sender_id)?.kind,
    message.type,
    typeof message.content,
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    message.created_at,
    message.edited_at,
    message.topic_root_id && state.branch?.root.closed_at,
    notificationLabel(chat, message),
    isMember(state, state.threads.get(message.thread_id)),
    state.me?.id,
  ];
  if (existing && unchanged(chat, existing, signature)) return existing;
  const element = messageElement(chat, message);
  messageSignatures.set(element, signature);
  return element;
}
// Keep existing portraits when another person joins the thread.
/** @param {Chat} chat @param {HTMLElement} control @param {ReturnType<typeof portraitFields>[]} participants */
function replyPortraits(chat, control, participants) {
  if (participants.length) {
    const stack =
      control.querySelector('.reply-avatar-stack') ||
      el('span', { class: 'reply-avatar-stack', 'aria-hidden': 'true' });
    reconcileChildren(
      stack,
      participants.map((fields, index) => {
        const previous = stack.children[index];
        if (previous && unchanged(chat, previous, fields)) return previous;
        const [id, name] = fields;
        const element = avatar(chat.state, name, id);
        element.dataset.personId = id;
        element.title = name;
        chat.messageSignatures.set(element, fields);
        return element;
      }),
    );
    return stack;
  }
  const previous = control.querySelector('.thread-link-icon');
  if (previous) return previous;
  const symbol = icon(
    'M5 3.5h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z',
    '0 0 20 20',
  );
  symbol.classList.add('thread-link-icon');
  return symbol;
}
/** @param {Chat} chat @param {string} id */
function topicReplyButton(chat, id) {
  return actionButton(
    { text: '', action: 'open-topic', id, className: 'text-button reply-count' },
    (event) => {
      void chat.actions.openTopic(id, { focus: event.isTrusted && event.detail === 0 });
    },
  );
}
/** @param {HTMLElement} control @param {string} className @param {string} text */
function replyLabel(control, className, text) {
  const label = control.querySelector('.' + className) || el('span', className);
  setText(label, text);
  return label;
}
/** @param {Chat} chat @param {Message} message */
function replySummary(chat, message) {
  const { state } = chat;
  const draft =
    state.branch?.root.id === message.id ? '' : draftLabel(state, 'topic:' + message.id);
  const count = Number(message.reply_count || 0);
  const unread = count ? Number(message.unread_count || 0) : 0;
  const lastActivity = count ? message.last_activity : undefined;
  const closed = Boolean(message.closed_at);
  const participants = (message.reply_participant_ids || []).map((id) => portraitFields(chat, id));
  /** @type {unknown[]} */
  const signature = [draft, count, unread, lastActivity, closed];
  for (const fields of participants) signature.push(...fields);
  return { draft, count, unread, lastActivity, closed, participants, signature };
}
/** @param {HTMLButtonElement} control @param {ReturnType<typeof replySummary>} summary */
function replyLabels(control, { count, draft, unread, lastActivity, closed }) {
  const labels = [
    replyLabel(control, 'reply-count-label', count ? plural(count, 'reply', 'replies') : 'Reply'),
  ];
  const marker = setDraftLabel(control, draft);
  if (marker) labels.push(marker);
  if (unread > 0) {
    // The count covers the original as well as replies.
    const badge =
      control.querySelector('span.unread-badge') ||
      el('span', { class: 'unread-badge', role: 'img' });
    const label = plural(unread, 'unread message', 'unread messages') + ' in this thread';
    control.title = label;
    badge.setAttribute('aria-label', label);
    labels.push(badge);
  } else control.removeAttribute('title');
  const last = lastActivity ? messageTime(lastActivity, { includeYear: false }) : '';
  if (last) labels.push(replyLabel(control, 'reply-last', 'Last reply ' + last));
  if (closed) labels.push(replyLabel(control, 'reply-closed', 'Closed'));
  return labels;
}
// Replacing the button or the pressed label cancels an in-progress Space press or click.
/** @param {Chat} chat @param {HTMLElement} entry @param {Message} message */
export function updateTopicActions(chat, entry, message) {
  const actions = $('.topic-actions', entry);
  const summary = replySummary(chat, message);
  if (unchanged(chat, actions, summary.signature)) return;
  let control = actions.querySelector('button');
  if (!control) {
    control = topicReplyButton(chat, message.id);
    actions.prepend(control);
  }
  const expanded = Boolean(summary.count || summary.draft);
  entry.classList.toggle('no-replies', !expanded);
  control.classList.toggle('has-replies', expanded);
  let symbol;
  if (expanded) {
    delete control.dataset.tip;
    symbol = replyPortraits(chat, control, summary.participants);
  } else {
    symbol = icon('M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12Z');
    symbol.classList.add('reply-icon');
    control.dataset.tip = 'Reply in thread';
  }
  reconcileChildren(control, [symbol, ...replyLabels(control, summary)]);
  chat.messageSignatures.set(actions, summary.signature);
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

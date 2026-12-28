// @ts-check
// DOM helpers the chat modules share: finding a message's row, keeping focus on an action across a
// re-render, action buttons, the workspace error banner, the conversation's history status and
// what an empty conversation says.
// Nothing here reads chat state.
import { calendarDay } from '../shared/time.js';
import { $, $$, button, el, setText } from '../shared/dom.js';
import { plural } from './chat-people.js';

// Each pass advances in display order, including a pending message. A reply thread
// starts on the day of its root, which has its own divider outside the list.
/** @param {Element} list @param {{created_at?: string}} [root] */
export function dayDividers(list, root) {
  const existing = new Map(
    [...$$(':scope > .message-day-divider', list)].map((row) => [row.dataset.day, row]),
  );
  const now = new Date();
  let previous = new Date(root?.created_at ?? '').toDateString();
  /** @param {{created_at?: string}} message */
  return (message) => {
    const date = new Date(message.created_at ?? '');
    const day = date.toDateString();
    if (day === previous) return null;
    previous = day;
    if (!Number.isFinite(date.getTime())) return null;
    const label = calendarDay(date, now, 'long');
    const divider = existing.get(day) || el('div', 'message-day-divider');
    if (!divider.firstElementChild) divider.append(el('span'));
    setText(divider.children[0], label);
    divider.dataset.day = day;
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-label', label);
    return divider;
  };
}

// The row in container for a message, such as its .topic-entry; any element by default.
/** @param {Element} container @param {string} id */
export function messageRow(container, id, rows = '') {
  return container.querySelector(`${rows}[data-message="${CSS.escape(id)}"]`);
}
/**
 * The action that has focus in container, to focus again after its buttons are rebuilt.
 * @typedef {{ action: string, id: string }} FocusMark
 * @param {Element} container @returns {FocusMark | null}
 */
export function focusMark(container) {
  const item = /** @type {HTMLElement | null | undefined} Actions are buttons. */ (
    document.activeElement?.closest('[data-action]')
  );
  return item && container.contains(item)
    ? /** @type {FocusMark} Action buttons carry both data attributes. */ ({
        action: item.dataset.action,
        id: item.dataset.id,
      })
    : null;
}
/** @param {string} action @param {string} id */
export const actionSelector = (action, id) =>
  `[data-action="${CSS.escape(action)}"][data-id="${CSS.escape(id)}"]`;
/** @param {Element} container @param {FocusMark | null} mark */
export function restoreFocus(container, mark) {
  if (mark) $(actionSelector(mark.action, mark.id), container)?.focus({ preventScroll: true });
}
// A button for one action on one item, which focusMark can find again after a re-render.
/**
 * @param {{ text: string, action: string, id: string, className?: string }} control
 * @param {(event: MouseEvent) => void} run
 */
export function actionButton({ text, action, id, className = 'text-button' }, run) {
  const control = button(text, className, run);
  control.dataset.action = action;
  control.dataset.id = id;
  return control;
}
const ERROR_SHOWN = 4000;
let errorAt = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let errorTimer;
export function setError(message = '') {
  clearTimeout(errorTimer);
  errorAt = Date.now();
  $('#workspace-error').hidden = !message;
  $('#workspace-error-text').textContent = message;
}
// A sync that succeeds clears the error, but one often follows within moments, so an error from
// anything else stays long enough to read.
export function clearError() {
  if ($('#workspace-error').hidden) return;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(setError, Math.max(0, errorAt + ERROR_SHOWN - Date.now()));
}
// A reopened conversation's kept rows stop being an inert preview once its transcript renders.
export function endPreview() {
  $('#messages').inert = false;
  $('#message-scroll').classList.remove('is-cached');
}
// Loading shows placeholder rows shaped like messages; errors and other notes show as text.
/** @param {string} text */
export function setHistoryStatus(text, loading = false) {
  const status = $('#history-status');
  status.textContent = text;
  status.classList.toggle('is-loading', loading);
}
// A conversation whose first page failed, in place of its preview or placeholders.
export function showLoadFailure() {
  endPreview();
  $('#messages').replaceChildren();
  setHistoryStatus('Messages couldn’t be loaded. Use Retry to try again.');
}
// What an empty conversation says: a channel starts with its name, a DM with the person, a group
// with its members, and one the reader only observes says messages will show there.
/** @param {{ kind: 'channel' | 'custom' | 'group' | 'direct', label: string, canSend: boolean, faces: HTMLElement[] }} empty */
export function paintEmpty({ kind, label, canSend, faces }) {
  const box = $('#message-empty');
  const [symbol, heading, text] = !canSend
    ? ['#', 'No messages yet', 'Messages in this conversation will appear here.']
    : kind === 'channel'
      ? ['#', `This is the start of #${label}`, 'Everyone in this workspace can read this channel.']
      : kind === 'custom'
        ? [
            '#',
            `This is the start of #${label}`,
            'People in this workspace can read the channel. Agents need to be members.',
          ]
        : kind === 'direct'
          ? ['@', `Start a conversation with ${label}`, 'Share context or ask a question.']
          : ['#', 'Start the conversation', 'Everyone in this group can read the conversation.'];
  const mark = $('.empty-symbol', box);
  mark.classList.toggle('has-faces', faces.length > 0);
  mark.replaceChildren(...(faces.length ? faces : [symbol]));
  $('h2', box).textContent = heading;
  $('p', box).textContent = text;
}

// The conversation list and reply buttons use the same text-only marker, never a draft preview.
/** @param {Element} host @param {string | undefined} label */
export function setDraftLabel(host, label) {
  const previous = host.querySelector('.draft-label');
  if (!label) {
    previous?.remove();
    return;
  }
  const marker = previous || el('span', 'draft-label');
  marker.classList.toggle('is-warning', label !== 'Draft');
  setText(marker, label);
  if (!previous) host.append(marker);
  return marker;
}
// A row's unread dot, kept while it shows. arriving marks a new dot to fade in.
/** @param {Element} host @param {{ show: unknown, count?: number, arriving?: boolean }} dot */
export function setUnreadDot(host, { show, count, arriving = false }) {
  let dot = host.querySelector('.conversation-unread');
  if (!show) {
    dot?.remove();
    return;
  }
  const label = count ? plural(count, 'unread message', 'unread messages') : 'New messages';
  if (!dot) {
    dot = el('span', {
      class: 'conversation-unread' + (arriving ? ' is-arriving' : ''),
      role: 'img',
    });
    host.append(dot);
  }
  dot.setAttribute('aria-label', label);
  dot.setAttribute('title', label);
}
/** @param {Element} link @param {boolean} current */
export function markCurrent(link, current) {
  link.classList.toggle('selected', current);
  link.setAttribute('aria-current', current ? 'page' : 'false');
}

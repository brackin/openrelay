// @ts-check
// Chat presentation: message grouping, pending-message rows, the jump control and highlight.
import { getChatMotion } from './chat-motion.js';
import { el, button } from '../shared/dom.js';

// A run shares one visible notification label, including on small screens.
function sameAudience(a, b) {
  const first = a.mentions ?? [];
  const second = b.mentions ?? [];
  return (
    a.notify === b.notify &&
    a.reply_to === b.reply_to &&
    first.length === second.length &&
    first.every((id) => second.includes(id))
  );
}

// A thread summary or recipient change breaks a run even if both messages have the same author.
function continuesRun(message, previous) {
  return (
    previous &&
    message.thread_id === previous.thread_id &&
    message.sender_id === previous.sender_id &&
    message.type === 'text' &&
    previous.type === 'text' &&
    sameAudience(message, previous) &&
    !(Number(previous.reply_count) > 0)
  );
}

// Presentation helpers never create message IDs, read receipts or deliveries.
export function messageGrouping(message, previous) {
  const separate = { continuation: false, sameMinute: false };
  if (!continuesRun(message, previous)) return separate;
  const date = new Date(message.created_at),
    before = new Date(previous.created_at),
    gap = date.getTime() - before.getTime();
  const continuation =
    gap >= 0 && gap < 5 * 60 * 1000 && date.toDateString() === before.toDateString();
  return {
    continuation,
    sameMinute:
      continuation && Math.floor(date.getTime() / 60000) === Math.floor(before.getTime() / 60000),
  };
}

// A pending send waits this long before saying so; a quick confirmation never flashes a status.
const SLOW_SEND_MS = 800;
/**
 * A pending row's parts: who sent it and when, its avatar and content, and its Retry action.
 * @typedef {{ attempt: import('../types.js').SendAttempt, head: Node[], avatar: Node, content: Node,
 *   retry: () => void, entry: boolean }} PendingParts
 */
// A new pending row: a receipt slot that says "Sending…" when slow, an empty actions row like the
// saved message's, and a failure line with Retry. In the conversation pane it has an entry.
/** @param {PendingParts} parts */
function newPendingRow({ attempt, head, avatar, content, retry, entry }) {
  const row = el('article'),
    body = el('div', 'message-body'),
    meta = el('div', 'message-meta'),
    state = el('span', 'message-receipt message-send-state'),
    actions = el('div', 'message-reactions is-placeholder'),
    status = el('div', 'message-send-status');
  row.dataset.sendKey = attempt.key;
  state.append(el('span', 'message-send-label'));
  state.setAttribute('role', 'status');
  actions.setAttribute('aria-hidden', 'true');
  meta.append(...head, state);
  status.setAttribute('role', 'alert');
  status.append(el('span', 'message-send-failure'), button('Retry', 'message-send-retry', retry));
  body.append(meta, content, actions, status);
  row.append(avatar, body);
  if (!entry) return { row, outer: row };
  const outer = el('div', 'topic-entry is-pending-entry');
  outer.append(row);
  return { row, outer };
}
// A send still unconfirmed after SLOW_SEND_MS says so; each new wait (a retry) starts again.
/** @param {HTMLElement} row */
function sayWhenSlow(row) {
  setTimeout(() => {
    if (!row.isConnected || row.dataset.sendState !== 'pending') return;
    row.dataset.slow = 'true';
    paintSendState(row);
  }, SLOW_SEND_MS);
}
/** @param {HTMLElement} row */
function paintSendState(row) {
  const busy = row.dataset.sendState === 'pending',
    slow = busy && row.dataset.slow === 'true';
  row.classList.toggle('is-slow', slow);
  /** @type {HTMLElement} Made with the row. */ (
    row.querySelector('.message-send-label')
  ).textContent = slow ? 'Sending…' : '';
  // The alert's text changes as it shows, so assistive tech announces the failure.
  /** @type {HTMLElement} Made with the row. */ (row.querySelector('.message-send-status')).hidden =
    busy;
  /** @type {HTMLElement} Made with the row. */ (
    row.querySelector('.message-send-failure')
  ).textContent = busy ? '' : 'Send not confirmed';
}
/**
 * This page's unconfirmed send, shaped and grouped like the row that will replace it so nothing
 * moves when it is confirmed: the same header, time and receipt slot, and in the conversation
 * pane the same entry around it. It shows at 70% opacity (the stylesheet), says "Sending…" only
 * after SLOW_SEND_MS, and a failed send says so with Retry.
 * @param {PendingParts & { busy: boolean, existing: HTMLElement | null,
 *   grouping: { continuation: boolean, sameMinute: boolean } }} pending
 */
export function pendingMessage({ busy, existing, grouping, ...parts }) {
  const { row, outer } = reusePendingRow(existing, parts.attempt.key) || newPendingRow(parts);
  const was = row.dataset.sendState;
  row.dataset.sendState = busy ? 'pending' : 'failed';
  if (was !== row.dataset.sendState) delete row.dataset.slow;
  row.className = 'message ' + (busy ? 'is-pending' : 'is-failed');
  outer.classList.toggle('is-continuation', grouping.continuation);
  row.classList.toggle('is-continuation', grouping.continuation);
  row.classList.toggle('is-same-minute', grouping.sameMinute);
  if (busy && was !== 'pending') sayWhenSlow(row);
  paintSendState(row);
  return outer;
}
// The pending row already shown for this attempt, with its entry.
/** @param {HTMLElement | null} existing @param {string} key */
function reusePendingRow(existing, key) {
  const row = /** @type {HTMLElement | null | undefined} Rows are HTML elements. */ (
    existing?.matches('[data-send-key]') ? existing : existing?.querySelector('[data-send-key]')
  );
  return existing && row?.dataset.sendKey === key ? { row, outer: existing } : null;
}

// The floating jump control: "N new" while arrivals wait below, else an arrow once the reader is
// more than a screen above the latest message. It hides near the end.
/** @param {HTMLElement} button @param {number} count @param {{ away?: boolean }} [place] */
export function setArrivalPill(button, count, { away = false } = {}) {
  button.classList.toggle('has-new', count > 0);
  button.hidden = !count && !away;
  const number = /** @type {HTMLElement} The page's jump controls have one. */ (
      button.querySelector('[data-jump-count]')
    ),
    label = /** @type {HTMLElement} The page's jump controls have one. */ (
      button.querySelector('.jump-label')
    );
  number.hidden = !count;
  number.textContent = count ? String(count) : '';
  label.textContent = count ? ' new' : '';
  button.setAttribute(
    'aria-label',
    count
      ? `${count} new ${count === 1 ? 'message' : 'messages'}, jump to latest`
      : 'Jump to latest',
  );
  getChatMotion(button.ownerDocument).arrivals(button, count);
}

const highlights = new WeakMap();
export function highlightMessage(element) {
  if (!element) return;
  clearTimeout(highlights.get(element));
  element.classList.add('is-targeted');
  highlights.set(
    element,
    setTimeout(() => {
      element.classList.remove('is-targeted');
      highlights.delete(element);
    }, 1600),
  );
}

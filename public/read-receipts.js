// @ts-check
// Read receipt popover: metadata-only lookups, cached per message; never fetches bodies or marks
// read.
/** @import { Message } from './types.js' */
import { shortDate } from './time.js';
import { createMetadataBatcher } from './message-metadata.js';
import { $, el, icon, viewportBox } from './dom.js';

/** @param {any} reader */
const validReader = (reader) =>
  typeof reader?.principal_id === 'string' &&
  typeof reader.name === 'string' &&
  Number.isFinite(Date.parse(reader.read_at));
/** @param {any} recipient */
const validRecipient = (recipient) =>
  typeof recipient?.recipient_id === 'string' &&
  typeof recipient.name === 'string' &&
  typeof recipient.kind === 'string';
// First reads are monotonic. An older snapshot cannot erase a known read.
function mergeReceipt(receipt, previous) {
  if (
    !Array.isArray(receipt?.readers) ||
    !receipt.readers.every(validReader) ||
    !Array.isArray(receipt.recipients) ||
    !receipt.recipients.every(validRecipient)
  )
    return null;
  if (!previous?.readers.length) return receipt;
  const readers = new Map(previous.readers.map((reader) => [reader.principal_id, reader]));
  for (const reader of receipt.readers) readers.set(reader.principal_id, reader);
  return { ...receipt, readers: [...readers.values()] };
}

// Receipt lookups contain metadata only. They never fetch a body or mark it read.
/** @param {{ api: import('./api-client.js').Api, popover: HTMLElement }} options */
export function createReadReceipts({ api, popover }) {
  /** @type {string | null} */ let selectedMessage = null;
  /** @type {string | null} */ let dismissed = null;
  /** @type {HTMLButtonElement | null} */ let anchor = null;
  /** @type {HTMLButtonElement | null} */ let pointerFocus = null;
  /** @type {number | null} */ let opening = null;
  /** @type {number | null} */ let closing = null;
  let pinned = false,
    overAnchor = false,
    overCard = false;
  // The popover's markup in index.html has both.
  const list = /** @type {HTMLElement} */ (popover.querySelector('[data-receipt-list]')),
    status = /** @type {HTMLElement} */ (popover.querySelector('[data-receipt-status]'));
  /** A receipt button's message ID, which element() sets. @param {HTMLElement} button */
  const messageOf = (button) => /** @type {string} */ (button.dataset.receiptMessage);
  const buttons = () => [
    .../** @type {NodeListOf<HTMLButtonElement>} The selector names the tag. */ (
      document.querySelectorAll('button[data-receipt-message]')
    ),
  ];
  const batcher = createMetadataBatcher({
    api,
    kind: 'receipts',
    prefix: 'receipt',
    rows: buttons,
    merge: mergeReceipt,
    paint(changed) {
      for (const button of buttons()) if (changed.has(messageOf(button))) updateButton(button);
      if (!popover.hidden) renderDetails();
    },
  });
  const { cache, failed, refresh } = batcher;
  const label = (readers) =>
    readers.length === 1
      ? `Read by ${readers[0].name}`
      : `Read by ${readers.length} agents: ${readers.map((reader) => reader.name).join(', ')}`;
  function formatViewTime(value, now) {
    const date = new Date(value),
      time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (date.toDateString() === now.toDateString()) return time;
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
    return shortDate(date, now) + ', ' + time;
  }

  /** @param {HTMLButtonElement} button */
  function updateButton(button) {
    const id = messageOf(button),
      receipt = cache.get(id),
      readers = receipt?.readers || [];
    button.classList.toggle('is-read', readers.length > 0);
    button.setAttribute(
      'aria-label',
      readers.length
        ? label(readers)
        : failed.has(id)
          ? 'Read status unavailable'
          : receipt
            ? 'No read receipt yet'
            : 'Loading read status',
    );
    const count = /** @type {HTMLElement} element() adds it. */ (
      button.querySelector('[data-receipt-count]')
    );
    count.hidden = !readers.length;
    count.textContent = readers.length ? String(readers.length) : '';
  }
  function hide() {
    clearTimeout(opening);
    clearTimeout(closing);
    opening = closing = null;
    anchor?.removeAttribute('aria-describedby');
    anchor?.setAttribute('aria-expanded', 'false');
    popover.hidden = true;
    selectedMessage = null;
    anchor = null;
    pinned = overAnchor = overCard = false;
  }
  function position() {
    if (!anchor?.isConnected || !anchor.getClientRects().length || document.hidden) {
      hide();
      return;
    }
    const bounds = anchor.getBoundingClientRect(),
      pane = anchor.closest('.message-scroll,.topic-scroll')?.getBoundingClientRect();
    if (pane && (bounds.bottom <= pane.top || bounds.top >= pane.bottom)) {
      hide();
      return;
    }
    const { left: viewLeft, top: viewTop, width, height } = viewportBox(),
      leftEdge = viewLeft + 12,
      topEdge = viewTop + 12;
    popover.style.maxWidth = Math.max(0, Math.min(280, width - 24)) + 'px';
    popover.style.maxHeight = Math.max(0, height - 24) + 'px';
    const box = popover.getBoundingClientRect();
    const left = Math.max(leftEdge, Math.min(bounds.left, leftEdge + width - 24 - box.width));
    const below = bounds.bottom + 8,
      above = bounds.top - box.height - 8;
    const top = below + box.height <= topEdge + height - 24 ? below : Math.max(topEdge, above);
    popover.style.left = left + 'px';
    popover.style.top = top + 'px';
  }
  function renderDetails() {
    const receipt = cache.get(selectedMessage),
      unavailable = failed.has(
        /** @type {string} Details show a selected message. */ (selectedMessage),
      );
    const now = new Date();
    status.textContent = unavailable
      ? receipt?.readers.length
        ? 'Latest status unavailable. Showing known receipts.'
        : 'Read status is temporarily unavailable.'
      : !receipt
        ? 'Loading read status…'
        : !receipt.readers.length
          ? 'No read receipt yet.'
          : '';
    status.hidden = !status.textContent;
    list.replaceChildren(
      ...(receipt?.readers || []).map((reader) => {
        const item = el('li');
        item.dataset.reader = reader.principal_id;
        item.append(el('strong', '', reader.name));
        const value = el('time', '', formatViewTime(reader.read_at, now));
        value.dateTime = reader.read_at;
        value.title =
          'First viewed ' +
          new Date(reader.read_at).toLocaleString(undefined, {
            dateStyle: 'full',
            timeStyle: 'short',
          });
        item.append(value);
        return item;
      }),
    );
    if (!popover.hidden) position();
  }
  /** @param {HTMLButtonElement} button */
  function show(button, pin = false) {
    if (!button.isConnected || document.hidden || dismissed === messageOf(button)) return;
    clearTimeout(opening);
    clearTimeout(closing);
    opening = closing = null;
    if (anchor !== button) {
      anchor?.removeAttribute('aria-describedby');
      anchor?.setAttribute('aria-expanded', 'false');
    }
    anchor = button;
    selectedMessage = messageOf(button);
    pinned = pin;
    renderDetails();
    popover.hidden = false;
    button.setAttribute('aria-describedby', popover.id);
    button.setAttribute('aria-expanded', 'true');
    position();
  }
  function scheduleClose() {
    clearTimeout(closing);
    closing = setTimeout(() => {
      if (!pinned && !overAnchor && !overCard && document.activeElement !== anchor) hide();
    }, 160);
  }
  popover.addEventListener('pointerenter', () => {
    overCard = true;
    clearTimeout(closing);
  });
  popover.addEventListener('pointerleave', () => {
    overCard = false;
    scheduleClose();
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      const target = /** @type {Node} Document events target its nodes. */ (event.target);
      if (!popover.contains(target) && !anchor?.contains(target)) {
        hide();
        dismissed = null;
      }
    },
    { capture: true },
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !popover.hidden) {
      dismissed = selectedMessage;
      hide();
      event.preventDefault();
    }
    if (event.key === 'Tab') dismissed = null;
  });
  document.addEventListener(
    'scroll',
    (event) => {
      if (!popover.contains(/** @type {Node} Document events target its nodes. */ (event.target)))
        hide();
    },
    { capture: true, passive: true },
  );
  window.addEventListener('resize', hide);
  window.visualViewport?.addEventListener('resize', hide);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hide();
  });
  new MutationObserver(() => {
    if (anchor && !anchor.isConnected) hide();
  }).observe($('#workspace'), { childList: true, subtree: true });

  /** @param {Message} message */
  function element(message) {
    const button = el('button', 'message-receipt');
    button.type = 'button';
    button.dataset.receiptMessage = message.id;
    button.dataset.receiptThread = message.thread_id || '';
    button.dataset.receiptSeq = String(message.seq || 0);
    button.dataset.action = 'read-receipts';
    button.dataset.id = message.id;
    button.setAttribute('aria-controls', popover.id);
    button.setAttribute('aria-expanded', 'false');
    const count = el('span', '', undefined, { 'aria-hidden': 'true' });
    count.dataset.receiptCount = '';
    button.append(icon('M4 10.5 8 14.5 16 5.5', '0 0 20 20'), count);
    button.addEventListener('pointerdown', () => {
      pointerFocus = button;
    });
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      if (event.relatedTarget) dismissed = null;
      overAnchor = true;
      clearTimeout(closing);
      clearTimeout(opening);
      opening = setTimeout(() => show(button), 120);
    });
    button.addEventListener('pointerleave', (event) => {
      overAnchor = false;
      clearTimeout(opening);
      if (event.relatedTarget) dismissed = null;
      scheduleClose();
    });
    button.addEventListener('focus', () => {
      if (pointerFocus === button) {
        pointerFocus = null;
        return;
      }
      show(button);
    });
    button.addEventListener('blur', () => {
      pointerFocus = null;
      scheduleClose();
    });
    button.addEventListener('click', (event) => {
      dismissed = pointerFocus = null;
      if (event.detail && anchor === button && !popover.hidden && pinned) hide();
      else show(button, event.detail > 0);
    });
    updateButton(button);
    return button;
  }
  function invalidate({ clear = false } = {}) {
    batcher.reset(clear);
    hide();
    dismissed = pointerFocus = null;
    list.replaceChildren();
    status.textContent = '';
    status.hidden = true;
  }
  return {
    element,
    refresh,
    invalidate,
    needsRefresh: () =>
      buttons().some(
        (button) =>
          button.closest('.message')?.getClientRects().length && failed.has(messageOf(button)),
      ),
  };
}

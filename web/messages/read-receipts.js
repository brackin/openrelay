// @ts-check
// Read receipt metadata is cached per message. Only the active button owns a popover.
/** @import { Message, Person } from '../types.js' */
import { clockTime, calendarDay } from '../shared/time.js';
import { createMetadataBatcher } from './message-metadata.js';
import { $$, $, el, icon } from '../shared/dom.js';
import { fitPopover, watchMessageAnchor } from './message-popover.js';
/** @typedef {ReturnType<typeof createMetadataBatcher>} Receipts */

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

/** A receipt button's message ID, which element() sets. @param {HTMLElement} button */
const messageOf = (button) => /** @type {string} */ (button.dataset.receiptMessage);
const buttons = () => [...$$('button[data-receipt-message]')];
const label = (readers) =>
  readers.length === 1
    ? `Read by ${readers[0].name}`
    : `Read by ${readers.length} agents: ${readers.map((reader) => reader.name).join(', ')}`;
function formatViewTime(value, now) {
  const date = new Date(value),
    time = clockTime(date);
  const day = calendarDay(date, now);
  return day === 'Today' ? time : day + ', ' + time;
}

/** @param {HTMLButtonElement} button @param {Receipts} receipts */
function updateButton(button, { cache, failed }) {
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
  const count = $('[data-receipt-count]', button);
  count.hidden = !readers.length;
  count.textContent = readers.length ? String(readers.length) : '';
}

function receiptStatus(receipt, unavailable) {
  if (unavailable)
    return receipt?.readers.length
      ? 'Latest status unavailable. Showing known receipts.'
      : 'Read status is temporarily unavailable.';
  if (!receipt) return 'Loading read status…';
  return receipt.readers.length ? '' : 'No read receipt yet.';
}

class ReceiptPopover {
  /** @type {string | null} */ dismissed = null;
  /** @type {HTMLButtonElement | null} */ anchor = null;
  /** @type {HTMLButtonElement | null} */ pointerFocus = null;
  /** @type {number | null} */ opening = null;
  /** @type {number | null} */ closing = null;
  pinned = false;

  /** @param {HTMLElement} popover @param {Receipts} receipts */
  constructor(popover, receipts) {
    this.popover = popover;
    this.receipts = receipts;
    this.list = $('[data-receipt-list]', popover);
    this.status = $('[data-receipt-status]', popover);
    popover.addEventListener('pointerenter', () => clearTimeout(this.closing));
    popover.addEventListener('pointerleave', () => this.scheduleClose());
    document.addEventListener(
      'pointerdown',
      (event) => {
        const target = /** @type {Node} Document events target its nodes. */ (event.target);
        if (!popover.contains(target) && !this.anchor?.contains(target)) {
          this.hide();
          this.dismissed = null;
        }
      },
      { capture: true },
    );
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.anchor) {
        this.dismissed = messageOf(this.anchor);
        this.hide();
        event.preventDefault();
      }
      if (event.key === 'Tab') this.dismissed = null;
    });
    document.addEventListener(
      'scroll',
      (event) => {
        if (!popover.contains(/** @type {Node} Document events target its nodes. */ (event.target)))
          this.hide();
      },
      { capture: true, passive: true },
    );

    watchMessageAnchor(this, () => this.hide());
  }
  hide() {
    clearTimeout(this.opening);
    clearTimeout(this.closing);
    this.releaseAnchor();
    this.popover.hidden = true;
    this.pinned = false;
  }
  releaseAnchor() {
    this.anchor?.removeAttribute('aria-describedby');
    this.anchor?.setAttribute('aria-expanded', 'false');
    this.anchor = null;
  }

  renderDetails() {
    const { anchor, popover, list, status, receipts } = this;
    if (!anchor) return;
    const id = messageOf(anchor),
      receipt = receipts.cache.get(id),
      unavailable = receipts.failed.has(id);
    const now = new Date();
    status.textContent = receiptStatus(receipt, unavailable);
    status.hidden = !status.textContent;
    list.replaceChildren(
      ...(receipt?.readers || []).map((reader) => {
        const item = el('li');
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

    const view = fitPopover(popover, anchor, { width: 280, margin: 12 });
    if (!view) return this.hide();
    const { rect, leftEdge, topEdge, right, bottom } = view,
      box = popover.getBoundingClientRect();
    popover.style.left = Math.max(leftEdge, Math.min(rect.left, right - box.width)) + 'px';
    const below = rect.bottom + 8,
      above = rect.top - box.height - 8;
    popover.style.top = (below + box.height <= bottom ? below : Math.max(topEdge, above)) + 'px';
  }
  /** @param {HTMLButtonElement} button */
  show(button, pin = false) {
    if (!button.isConnected || document.hidden || this.dismissed === messageOf(button)) return;
    clearTimeout(this.opening);
    clearTimeout(this.closing);
    if (this.anchor !== button) this.releaseAnchor();
    this.anchor = button;
    this.pinned = pin;
    this.popover.hidden = false;
    button.setAttribute('aria-describedby', this.popover.id);
    button.setAttribute('aria-expanded', 'true');
    this.renderDetails();
  }
  scheduleClose() {
    clearTimeout(this.closing);
    this.closing = setTimeout(() => {
      if (
        !this.pinned &&
        !this.anchor?.matches(':hover, :focus') &&
        !this.popover.matches(':hover, :focus-within')
      )
        this.hide();
    }, 160);
  }

  /** @param {HTMLButtonElement} button */
  bind(button) {
    button.addEventListener('pointerdown', () => {
      this.pointerFocus = button;
    });
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      if (event.relatedTarget) this.dismissed = null;
      clearTimeout(this.closing);
      clearTimeout(this.opening);
      this.opening = setTimeout(() => this.show(button), 120);
    });
    button.addEventListener('pointerleave', (event) => {
      clearTimeout(this.opening);
      if (event.relatedTarget) this.dismissed = null;
      this.scheduleClose();
    });
    button.addEventListener('focus', () => {
      if (this.pointerFocus === button) {
        this.pointerFocus = null;
        return;
      }
      this.show(button);
    });
    button.addEventListener('blur', () => {
      this.pointerFocus = null;
      this.scheduleClose();
    });
    button.addEventListener('click', (event) => {
      this.dismissed = this.pointerFocus = null;
      if (event.detail && this.anchor === button && this.pinned) this.hide();
      else this.show(button, event.detail > 0);
    });
  }
  reset() {
    this.hide();
    this.dismissed = this.pointerFocus = null;
    this.list.replaceChildren();
    this.status.textContent = '';
    this.status.hidden = true;
  }
}

// Names have no change cursor. Compare the actual cached values with the new
// roster, since a rename can land between a transcript and its receipt request.
/** @param {Person[]} members */
function matchesRoster(members) {
  const names = new Map(members.map(({ id, name }) => [id, name]));
  return (receipt) =>
    receipt.readers.every((reader) => names.get(reader.principal_id) === reader.name) &&
    receipt.recipients.every((recipient) => names.get(recipient.recipient_id) === recipient.name);
}

// Receipt lookups contain metadata only. They never fetch a body or mark it read.
/** @param {{ api: import('../shared/api-client.js').Api, popover: HTMLElement }} options */
export function createReadReceipts({ api, popover }) {
  const batcher = createMetadataBatcher({
    api,
    kind: 'receipts',
    prefix: 'receipt',
    rows: buttons,
    merge: mergeReceipt,
    paint(changed) {
      for (const button of buttons())
        if (changed.has(messageOf(button))) updateButton(button, batcher);
      if (card.anchor && changed.has(messageOf(card.anchor))) card.renderDetails();
    },
  });

  const card = new ReceiptPopover(popover, batcher);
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
    card.bind(button);
    updateButton(button, batcher);
    return button;
  }
  return {
    element,
    /** @param {{ revision?: string, members?: Person[] }} options */
    refresh({ revision, members } = {}) {
      return batcher.refresh({ revision, canReuse: members && matchesRoster(members) });
    },
    invalidate({ clear = false } = {}) {
      batcher.reset(clear);
      card.reset();
    },
    needsRefresh: () =>
      buttons().some(
        (button) =>
          button.closest('.message')?.getClientRects().length &&
          batcher.failed.has(messageOf(button)),
      ),
  };
}

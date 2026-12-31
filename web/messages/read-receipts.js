// @ts-check
// Read receipt metadata is cached per message. Only the active button owns a popover.
/** @import { Message, MessageReceipts, Person, Reader } from '../types.js' */
import { isRecord } from '../shared/api-client.js';
import { clockTime, calendarDay } from '../shared/time.js';
import { receivingLabel } from '../settings/agent-activity.js';
import { createMetadataBatcher } from './message-metadata.js';
import { dmDelivery } from './dm-delivery.js';
import { $$, $, el, icon } from '../shared/dom.js';
import { fitPopover, watchMessageAnchor } from './message-popover.js';
/** @typedef {MessageReceipts['recipients'][number]} WireRecipient */
/** @typedef {Omit<WireRecipient,'kind'|'read_at'|'acked_at'> & {kind:string} & Partial<Pick<WireRecipient,'read_at'|'acked_at'>>} Recipient */
/** @typedef {{readers:Reader[], recipients:Recipient[]}} Receipt */
/** @typedef {ReturnType<typeof createMetadataBatcher<Receipt>>} Receipts */
/** @typedef {{showRecipients:(thread?:string)=>boolean, receivingFor:(id:string) => import('../settings/agent-activity.js').Receiving}} RecipientInfo */

/** @param {unknown} value */
const validTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
/** @param {unknown} reader @returns {reader is Reader} */
const validReader = (reader) =>
  isRecord(reader) &&
  typeof reader.principal_id === 'string' &&
  typeof reader.name === 'string' &&
  validTime(reader.read_at);
/** @param {unknown} recipient @returns {recipient is Recipient} */
const validRecipient = (recipient) =>
  isRecord(recipient) &&
  typeof recipient.recipient_id === 'string' &&
  typeof recipient.name === 'string' &&
  typeof recipient.kind === 'string' &&
  (recipient.read_at == null || validTime(recipient.read_at)) &&
  (recipient.acked_at == null || validTime(recipient.acked_at)) &&
  (recipient.settled === undefined || typeof recipient.settled === 'boolean');
/** @param {unknown} value @returns {value is Receipt} */
const validReceipt = (value) =>
  isRecord(value) &&
  Array.isArray(value.readers) &&
  value.readers.every(validReader) &&
  Array.isArray(value.recipients) &&
  value.recipients.every(validRecipient);

// First reads are monotonic. An older snapshot cannot erase a known read.
/** @param {unknown} receipt @param {Receipt | undefined} previous @returns {Receipt | null} */
function mergeReceipt(receipt, previous) {
  if (!validReceipt(receipt)) return null;
  if (!previous?.readers.length) return receipt;
  const readers = new Map(previous.readers.map((reader) => [reader.principal_id, reader]));
  for (const reader of receipt.readers) readers.set(reader.principal_id, reader);
  return { ...receipt, readers: [...readers.values()] };
}

/** A receipt button's message ID, which element() sets. @param {HTMLElement} button */
const messageOf = (button) => /** @type {string} */ (button.dataset.receiptMessage);
const buttons = () => [...$$('button[data-receipt-message]')];
/** @param {Reader[]} readers */
const label = (readers) =>
  readers.length === 1
    ? `Fetched by ${readers[0].name}`
    : `Fetched by ${readers.length} agents · ${readers.map((reader) => reader.name).join(', ')}`;
/** @param {string} value @param {Date} now */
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
        ? 'Status unavailable'
        : receipt
          ? 'No fetch recorded yet'
          : 'Loading status',
  );
  const count = $('[data-receipt-count]', button);
  count.hidden = !readers.length;
  count.textContent = readers.length ? String(readers.length) : '';
}

/** @param {Receipt|undefined} receipt @param {boolean} unavailable */
function receiptStatus(receipt, unavailable) {
  if (unavailable)
    return receipt?.readers.length
      ? 'Latest status unavailable. Showing known receipts.'
      : 'Fetch status is temporarily unavailable.';
  if (!receipt) return 'Loading status…';
  return receipt.readers.length ? '' : 'No fetch recorded yet.';
}

// Relay records an acknowledgment on automatic settlement, too. A receiving mode
// describes the agent's settings, not whether a particular wake succeeded.
/** @param {Recipient} recipient @param {RecipientInfo['receivingFor']} receivingFor */
function recipientDetail(recipient, receivingFor) {
  if (recipient.settled) return 'Cleared by Relay';
  if (recipient.acked_at) return 'Acknowledged';
  const mode = receivingFor(recipient.recipient_id);
  return mode === 'configured' ? 'Automatic notifications' : receivingLabel(mode);
}

// Context fetches can come from agents outside the delivery list.
/** @param {Receipt} receipt @param {RecipientInfo['receivingFor']} receivingFor */
function unfetchedRecipients({ readers, recipients }, receivingFor) {
  const fetched = new Set(readers.map((reader) => reader.principal_id));
  const rows = [];
  for (const recipient of recipients) {
    const { recipient_id, name, kind, read_at } = recipient;
    if (kind !== 'agent' || read_at || fetched.has(recipient_id)) continue;
    const row = el('li');
    row.append(el('strong', '', name), el('span', '', recipientDetail(recipient, receivingFor)));
    rows.push(row);
  }
  return rows;
}

// A card can cross the divider between the conversation and its replies.
// Keep both writing areas reachable, including a taller multi-line draft.
/** @param {number} left @param {number} right @param {number} bottom */
function aboveComposers(left, right, bottom) {
  for (const form of $$('#main-composer, #topic-composer')) {
    const box = form.getBoundingClientRect();
    if (box.left < right && box.right > left) bottom = Math.min(bottom, box.top - 8);
  }
  return bottom;
}

class ReceiptPopover {
  /** @type {string | null} */ dismissed = null;
  /** @type {HTMLButtonElement | null} */ anchor = null;
  /** @type {HTMLButtonElement | null} */ pointerFocus = null;
  /** @type {number | null} */ opening = null;
  /** @type {number | null} */ closing = null;
  pinned = false;

  /** @param {HTMLElement} popover @param {Receipts} receipts @param {RecipientInfo} info */
  constructor(popover, receipts, info) {
    this.popover = popover;
    this.receipts = receipts;
    this.info = info;
    this.heading = $('#read-receipts-title', popover);
    this.list = $('[data-receipt-list]', popover);
    this.status = $('[data-receipt-status]', popover);
    this.recipients = $('[data-receipt-recipients]', popover);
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
          this.position();
      },
      { capture: true, passive: true },
    );

    watchMessageAnchor(this, () => this.position());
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
    const { anchor, list, status, receipts } = this;
    if (!anchor) return;
    const id = messageOf(anchor),
      receipt = receipts.cache.get(id),
      unavailable = receipts.failed.has(id);
    const now = new Date();
    const rows =
      receipt && !unavailable && this.info.showRecipients(anchor.dataset.receiptThread)
        ? unfetchedRecipients(receipt, this.info.receivingFor)
        : [];
    const readers = receipt?.readers || [];
    this.heading.hidden = !readers.length;
    this.recipients.replaceChildren(...rows);
    status.textContent = rows.length ? 'No fetch recorded' : receiptStatus(receipt, unavailable);
    status.hidden = !status.textContent;
    list.replaceChildren(
      ...readers.map((reader) => {
        const item = el('li');
        item.append(el('strong', '', reader.name));
        const value = el('time', '', formatViewTime(reader.read_at, now));
        value.dateTime = reader.read_at;
        value.title =
          'First fetched ' +
          new Date(reader.read_at).toLocaleString(undefined, {
            dateStyle: 'full',
            timeStyle: 'short',
          });
        item.append(value);
        return item;
      }),
    );

    this.position();
  }
  position() {
    const { anchor, popover } = this;
    if (!anchor) return;
    const view = fitPopover(popover, anchor, { width: 280, margin: 12 });
    if (!view) return this.hide();
    const { rect, leftEdge, topEdge, right } = view;
    const { width, height } = popover.getBoundingClientRect();
    const left = Math.max(leftEdge, Math.min(rect.left, right - width));
    const bottom = aboveComposers(left, left + width, view.bottom);
    const above = Math.min(bottom, rect.top - 8),
      below = rect.bottom + 8;
    // Prefer a full card below the button. Scroll a long list on the roomier side.
    const down = below + height <= bottom || bottom - below > above - topEdge;
    const room = down ? bottom - below : above - topEdge;
    if (room <= 0) return this.hide();
    if (height > room) popover.style.maxHeight = room + 'px';
    popover.style.left = left + 'px';
    popover.style.top = (down ? below : Math.max(topEdge, above - height)) + 'px';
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
    this.recipients.replaceChildren();
    this.status.textContent = '';
    this.status.hidden = true;
  }
}

// Names have no change cursor. Compare the actual cached values with the new
// roster, since a rename can land between a transcript and its receipt request.
/** @param {Person[]} members @returns {(receipt:Receipt)=>boolean} */
function matchesRoster(members) {
  const names = new Map(members.map(({ id, name }) => [id, name]));
  return (receipt) =>
    receipt.readers.every((reader) => names.get(reader.principal_id) === reader.name) &&
    receipt.recipients.every((recipient) => names.get(recipient.recipient_id) === recipient.name);
}

/** @param {Message} message @param {ReceiptPopover} card */
function receiptButton(message, card) {
  const button = el('button', 'message-receipt');
  button.type = 'button';
  button.dataset.receiptMessage = message.id;
  button.dataset.receiptThread = message.thread_id || '';
  button.dataset.receiptSeq = String(message.seq || 0);
  button.dataset.action = 'read-receipts';
  button.dataset.id = message.id;
  button.setAttribute('aria-controls', card.popover.id);
  button.setAttribute('aria-expanded', 'false');
  const count = el('span', { 'aria-hidden': 'true' });
  count.dataset.receiptCount = '';
  button.append(icon('M4 10.5 8 14.5 16 5.5', '0 0 20 20'), count);
  card.bind(button);
  updateButton(button, card.receipts);
  return button;
}

// Receipt lookups contain metadata only. They never fetch a body or mark it read.
/** @param {RecipientInfo & { api: import('../shared/api-client.js').Api, popover: HTMLElement, now:()=>number }} options */
export function createReadReceipts({ api, popover, receivingFor, showRecipients, now }) {
  /** @type {ReturnType<typeof dmDelivery>|undefined} */
  let latest;
  let working = false;
  function refreshDirect() {
    if (!latest) return;
    const { id, peer } = latest;
    latest.update(batcher.cache.get(id), {
      failed: batcher.failed.has(id),
      receiving: receivingFor(peer),
      working,
      now: now(),
    });
  }
  const batcher = createMetadataBatcher({
    api,
    kind: 'receipts',
    prefix: 'receipt',
    rows: buttons,
    merge: mergeReceipt,
    paint(changed) {
      for (const button of buttons())
        if (changed.has(messageOf(button))) updateButton(button, batcher);
      if (latest && changed.has(latest.id)) refreshDirect();
      if (card.anchor && changed.has(messageOf(card.anchor))) card.renderDetails();
    },
  });

  const card = new ReceiptPopover(popover, batcher, { showRecipients, receivingFor });
  return {
    /** @param {Message} message */
    element: (message) => receiptButton(message, card),
    refreshReceiving() {
      refreshDirect();
      if (card.anchor && card.recipients.childElementCount) card.renderDetails();
    },
    /** @param {boolean} visible */
    setWorking(visible) {
      if (working === visible) return;
      working = visible;
      refreshDirect();
    },
    refreshDelivery() {
      const row = latest?.pendingReceipt;
      return !row || batcher.refresh({ row });
    },
    /** @param {Element|null} row @param {string|undefined} peer */
    showLatest(row, peer) {
      if (latest && latest.row === row && latest.peer === peer) return;
      latest?.remove();
      latest = row && peer ? dmDelivery(row, peer) : undefined;
      refreshDirect();
    },
    /** @param {{ revision?: string, members?: Person[] }} options */
    refresh({ revision, members } = {}) {
      return batcher.refresh({ revision, canReuse: members && matchesRoster(members) });
    },
    invalidate({ clear = false } = {}) {
      latest?.remove();
      latest = undefined;
      batcher.reset(clear);
      card.reset();
    },
    needsRefresh: batcher.needsRefresh,
  };
}

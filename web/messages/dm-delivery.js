// @ts-check
// One receipt in words for the owner's last DM. Work only from the same
// metadata as the receipt popover and the agent's receiving label.
/** @import { Receipt } from './read-receipts.js' */
/** @import { Receiving } from '../settings/agent-activity.js' */
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { notificationSettings } from '../settings/agent-activity.js';
import { checkLabel, manualCheck } from '../shared/manual-check.js';
import { $, el, setText } from '../shared/dom.js';

/** @typedef {{failed: boolean, receiving: Receiving, working: boolean, now: number}} Status */
/** @typedef {{text:string, pending?:boolean, action?:'manual'|'attention'|'check'}} Delivery */

/** @param {string} name @param {Status & {sentAt:number}} status @returns {Delivery} */
function waiting(name, { receiving, working, now, sentAt }) {
  if (receiving === 'manual') return { text: checkLabel(name), action: 'manual' };
  if (receiving === 'attention')
    return { text: `${name} may not have been notified`, action: 'attention' };
  if (receiving === 'configured' && !working && now - sentAt >= 120_000)
    return { text: `${name} hasn’t opened this yet`, action: 'check' };
  return { text: `Sent to ${name}` };
}

/** @param {Receipt | undefined} receipt @param {string} peer
 * @param {Status & {sentAt:number}} status @returns {Delivery} */
function delivery(receipt, peer, status) {
  const recipient = receipt?.recipients.find(
    (item) => item.recipient_id === peer && item.kind === 'agent',
  );
  // Relay also writes acked_at on automatic settlement. Neither proves a fetch or reply.
  if (recipient?.settled) return { text: 'Relay cleared this delivery' };
  if (recipient?.acked_at) return { text: `${recipient.name} acknowledged delivery` };
  const fetched = receipt?.readers.find((reader) => reader.principal_id === peer);
  if (fetched) return { text: `Opened by ${fetched.name}`, pending: Boolean(recipient) };
  if (status.failed) return { text: 'Status unavailable' };
  if (!recipient) return { text: 'Sent', pending: !receipt };
  return { ...waiting(recipient.name, status), pending: true };
}

/** @param {Element} row @param {string} peer */
export function dmDelivery(row, peer) {
  const meta = $('.message-meta', row);
  const sentAt = Date.parse($('time', meta).dateTime);
  const receipt = $('button[data-receipt-message]', meta);
  let pending = true;
  const id = /** @type {string} */ (receipt.dataset.receiptMessage);
  const line = el('div', 'message-delivery');
  const text = el('span', { id: 'dm-delivery-text', role: 'status' });
  const { copy, input, result } = manualCheck(peer, { message: id });
  const review = el('a', { class: 'text-button', href: notificationSettings(peer) });
  receipt.append(text);
  receipt.setAttribute('aria-labelledby', text.id);
  line.append(receipt, copy, review, input, result);
  $('.message-body', row).append(line);
  return {
    row,
    id,
    peer,
    get pendingReceipt() {
      return pending ? receipt : undefined;
    },
    /** @param {Receipt|undefined} snapshot @param {Status} status */
    update(snapshot, status) {
      const state = delivery(snapshot, peer, { ...status, sentAt });
      pending = Boolean(state.pending);
      if (text.textContent === state.text && line.dataset.receiving === (state.action ?? ''))
        return;
      const paint = () => {
        setText(text, state.text);
        line.dataset.receiving = state.action ?? '';
        copy.hidden = state.action !== 'manual';
        review.hidden = state.action !== 'attention' && state.action !== 'check';
        setText(review, state.action === 'check' ? 'Check connection' : 'Fix notifications');
        input.hidden = true;
        result.textContent = '';
      };
      if (!text.textContent) paint();
      else keepMessagePosition(paint, { within: line });
    },
    remove() {
      text.remove();
      receipt.removeAttribute('aria-labelledby');
      meta.append(receipt);
      line.remove();
    },
  };
}

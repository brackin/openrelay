// @ts-check
// One receipt in words for the owner's last DM. Work only from the same
// metadata as the receipt popover and the agent's receiving label.
/** @import { Receipt } from './read-receipts.js' */
/** @import { Receiving } from '../settings/agent-activity.js' */
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { copyField } from '../settings/settings-content.js';
import { $, el, button, setText } from '../shared/dom.js';

/** @param {Receipt | undefined} receipt @param {string} peer
 * @param {{ failed: boolean, receiving: Receiving }} status */
function delivery(receipt, peer, { failed, receiving }) {
  const recipient = receipt?.recipients.find(
    (item) => item.recipient_id === peer && item.kind === 'agent',
  );
  const fetched = receipt?.readers.some((reader) => reader.principal_id === peer);
  if (recipient?.settled || recipient?.acked_at) return { text: 'Delivery cleared' };
  if (fetched) return { text: 'Retrieved', pending: Boolean(recipient) };
  if (failed) return { text: 'Status unavailable' };
  if (!recipient) return { text: 'Sent', pending: !receipt };
  return { text: 'Delivered to inbox', action: receiving, pending: true };
}

// The prompt identifies this one request without copying its contents, a
// credential, or any of the agent's other waiting messages.
/** @param {string} id @param {string} peer */
function manualCheck(id, peer) {
  const input = el('textarea', { readonly: '', 'aria-label': 'Prompt for the agent’s app' });
  input.value = `Use your existing Relay connection at ${location.origin}. Stop if your agent ID is not ${peer}. Check my direct message ${id} and reply there if it still needs a response. Leave other messages and receiving settings alone.`;
  input.hidden = true;
  const result = el('span', { role: 'status' });
  const copy = button('Copy check prompt', 'text-button', () => {
    void copyField(input, result, {
      copied: 'Copied. Paste in the agent’s app.',
      fallback: 'Copy the prompt and paste it in the agent’s app.',
      current: () => copy.isConnected && !copy.closest('[hidden]'),
      onFallback: () => {
        input.hidden = false;
      },
    });
  });
  copy.title = 'Copy a prompt to ask the agent to check this message in its app';
  return { input, result, copy };
}

/** @param {Element} row @param {string} peer */
export function dmDelivery(row, peer) {
  const meta = $('.message-meta', row);
  const receipt = $('button[data-receipt-message]', meta);
  let pending = true;
  const id = /** @type {string} */ (receipt.dataset.receiptMessage);
  const line = el('div', 'message-delivery');
  const text = el('span', { id: 'dm-delivery-text', role: 'status' });
  const { copy, input, result } = manualCheck(id, peer);
  const review = el(
    'a',
    { class: 'text-button', href: '/agents.html#wake-agent=' + encodeURIComponent(peer) },
    'Review notifications',
  );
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
    /** @param {Receipt|undefined} snapshot @param {boolean} failed @param {Receiving} receiving */
    update(snapshot, failed, receiving) {
      const state = delivery(snapshot, peer, { failed, receiving });
      pending = Boolean(state.pending);
      if (text.textContent === state.text && line.dataset.receiving === (state.action ?? ''))
        return;
      const paint = () => {
        setText(text, state.text);
        line.dataset.receiving = state.action ?? '';
        copy.hidden = state.action !== 'manual';
        review.hidden = state.action !== 'attention';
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

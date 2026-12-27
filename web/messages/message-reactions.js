// @ts-check
// Reaction rows share one metadata cache and one write per message across chat and thread views.
/** @import { Message, Reaction as ApiReaction } from '../types.js' */
import { createMetadataBatcher } from './message-metadata.js';
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { getChatMotion } from '../chat/chat-motion.js';
import { $$, $, el } from '../shared/dom.js';
import { ReactionPopovers, QUICK, button, nameOf } from './reaction-popovers.js';
import { isRecord, rejected, unauthorized } from '../shared/api-client.js';

const rows = () => [...$$('[data-reactions-message]')];
/** A reactions row's message ID, which element() sets. @param {HTMLElement} row */
const messageOf = (row) => /** @type {string} */ (row.dataset.reactionsMessage);
/** @typedef {Pick<ApiReaction['reactors'][number], 'principal_id'|'name'>} Reactor */
/** @typedef {Omit<ApiReaction, 'reactors'> & {reactors:Reactor[]}} Reaction */
/** @typedef {{ message_id: string, reactions: Reaction[] }} ReactionSummary */

/** @param {unknown} person @returns {person is Reactor} */
const validReactor = (person) =>
  isRecord(person) && typeof person.principal_id === 'string' && typeof person.name === 'string';
/** @param {unknown} reaction @returns {reaction is Reaction} */
const validReaction = (reaction) =>
  isRecord(reaction) &&
  typeof reaction.emoji === 'string' &&
  typeof reaction.count === 'number' &&
  Number.isInteger(reaction.count) &&
  reaction.count > 0 &&
  typeof reaction.reacted === 'boolean' &&
  Array.isArray(reaction.reactors) &&
  reaction.reactors.every(validReactor);
/** @param {unknown} data @returns {data is ReactionSummary} */
const valid = (data) =>
  isRecord(data) &&
  typeof data.message_id === 'string' &&
  Array.isArray(data.reactions) &&
  data.reactions.every(validReaction);

// A pill's state: its count, whether it is the viewer's own, and its accessible name.
/** @param {HTMLButtonElement} pill @param {Reaction} reaction @param {{writable:boolean,busy:boolean}} options */
function paintPill(pill, reaction, { writable, busy }) {
  const people = reaction.reactors.map((person) => person.name).join(', '),
    verb = reaction.reacted ? 'Remove' : 'Add';
  pill.classList.toggle('is-own', reaction.reacted);
  pill.classList.toggle('is-readonly', !writable);
  pill.setAttribute('aria-pressed', String(reaction.reacted));
  pill.setAttribute(
    'aria-label',
    `${nameOf(reaction.emoji)}: ${reaction.count}. ${people}.${writable ? ' ' + verb + ' your reaction.' : ''}`,
  );
  pill.removeAttribute('title');
  const count = $('.reaction-count', pill),
    before = count.textContent;
  count.textContent = String(reaction.count);
  // A count that changes in place rolls in from the direction it moved.
  if (before && before !== count.textContent)
    getChatMotion(pill.ownerDocument).tick(count, reaction.count - Number(before));
  pill.disabled = busy;
}

/** @param {HTMLButtonElement} control @param {boolean} busy @param {boolean} loaded */
function setControlState(control, busy, loaded) {
  // Native disabling drops keyboard focus just returned by the picker.
  const keepFocus =
    busy && control === document.activeElement && control.hasAttribute('data-reaction-add');
  control.disabled = !loaded || (busy && !keepFocus);
  if (keepFocus) control.setAttribute('aria-disabled', 'true');
  else control.removeAttribute('aria-disabled');
}

/**
 * An uncertain write keeps the exact PUT or DELETE for retry. An explicit rejection
 * allows a different reaction immediately.
 * @typedef {{ emoji:string, method:'PUT'|'DELETE',key?:string }} Intent
 * @typedef {(Intent & {state:'sending'|'uncertain'|'retrying'}) | {state:'rejected',reason:string}} Write
 */

/** @param {Intent} intent @param {Error} error @returns {Write} */
function failure({ emoji, method, key }, error) {
  if (!rejected(error)) return { state: 'uncertain', emoji, method, key };
  const verb = method === 'DELETE' ? 'removed' : 'added';
  return {
    state: 'rejected',
    reason: `Reaction wasn’t ${verb}. ${error.message || 'Please try another reaction.'}`,
  };
}

export class MessageReactions {
  /** @type {Map<string, Write>} */ writes = new Map();
  /** @type {number|null} */ scrollTimer = null;

  /**
   * @param {{ api: import('../shared/api-client.js').Api, avatar: (name: string, id: string) => HTMLElement, onLayout?: () => unknown }} options
   */
  constructor({ api, avatar, onLayout }) {
    this.api = api;
    this.onLayout = onLayout;
    this.batcher = createMetadataBatcher({
      api,
      kind: 'reactions',
      prefix: 'reactions',
      rows,
      busy: (id) => this.locked(id),
      merge: (item) => (valid(item) ? item : null),
      paint: (ids) => this.updateRows(ids),
    });
    this.popovers = new ReactionPopovers({
      avatar,
      lookup: (id, emoji) => this.lookup(id, emoji),
      toggle: (id, emoji) => this.toggle(id, emoji),
    });
  }
  /** @param {string} id */
  locked(id) {
    const write = this.writes.get(id);
    return !!write && write.state !== 'rejected';
  }
  /** @param {string} id @param {string} emoji */
  lookup(id, emoji) {
    return this.batcher.cache.get(id)?.reactions.find((item) => item.emoji === emoji);
  }

  /** @param {Message} message */
  element(message, { writable = false } = {}) {
    const row = el('div', 'message-reactions');
    row.dataset.reactionsMessage = message.id;
    row.dataset.reactionsThread = message.thread_id || '';
    row.dataset.reactionsSeq = String(message.seq || 0);
    row.dataset.reactionsWritable = String(writable);
    row.append(el('div', 'reaction-pills'));
    if (writable) {
      const tools = el(
        'div',
        { class: 'reaction-tools', role: 'group', 'aria-label': 'Quick reactions' },
        '',
      );
      for (const emoji of QUICK) {
        const quick = button('React with ' + nameOf(emoji), 'reaction-quick', () => {
          this.toggle(message.id, emoji);
        });
        quick.textContent = emoji;
        quick.dataset.reactionQuick = emoji;
        tools.append(quick);
      }
      // In the bar the label shows as OpenRelay's own tooltip, not the browser's.
      const barAdd = this.popovers.addButton(message.id, 'reaction-add');
      barAdd.removeAttribute('title');
      barAdd.dataset.tip = 'Add reaction';
      tools.append(barAdd);
      row.append(this.popovers.addButton(message.id, 'reaction-add reaction-add-inline'), tools);
    }
    const status = el('div', { class: 'reaction-error', role: 'status' }, '');
    row.append(status);
    this.updateRow(row);
    return row;
  }
  // A new pill for a reaction: it toggles the viewer's reaction when the row is writable, and
  // shows who reacted on hover or focus.
  /** @param {string} id @param {string} emoji @param {boolean} writable */
  newPill(id, emoji, writable) {
    const pill = button('', 'reaction-pill', () => {
      if (writable) this.toggle(id, emoji);
    });
    pill.dataset.reactionEmoji = emoji;
    pill.append(el('span', 'reaction-emoji', emoji), el('span', 'reaction-count'));

    this.popovers.bindPill(pill, id, emoji);
    return pill;
  }
  // Removes a pill, moving focus from it to the row's add button.
  /** @param {HTMLElement} row @param {HTMLButtonElement} pill */
  removePill(row, pill) {
    const focused = document.activeElement === pill;
    if (this.popovers.anchor === pill) this.popovers.hide();
    pill.remove();
    if (focused) $('button[data-reaction-add]', row)?.focus({ preventScroll: true });
  }
  // One pill per reaction, in order, kept while its emoji stays so focus and hover stay too.
  /** @param {HTMLElement} row @param {Reaction[]} reactions @param {{busy:boolean,added:string|null}} options */
  updatePills(row, reactions, { busy, added }) {
    const id = messageOf(row),
      writable = row.dataset.reactionsWritable === 'true',
      pills = $('.reaction-pills', row);
    const existing = new Map(
      [...$$('button.reaction-pill', pills)].map((item) => [item.dataset.reactionEmoji, item]),
    );
    for (const reaction of reactions) {
      let pill = existing.get(reaction.emoji);
      existing.delete(reaction.emoji);
      if (!pill) {
        pill = this.newPill(id, reaction.emoji, writable);
        pills.append(pill);
      }
      paintPill(pill, reaction, { writable, busy });
      if (added === reaction.emoji && reaction.reacted) getChatMotion(pill.ownerDocument).pop(pill);

      if (this.popovers.anchor === pill) this.popovers.renderTooltip(reaction);
    }
    for (const pill of existing.values()) this.removePill(row, pill);
  }

  /** @param {HTMLElement} row @param {string} id */
  updateStatus(row, id) {
    const status = $('.reaction-error', row);
    const write = this.writes.get(id);
    if (!write || write.state === 'sending') {
      status.hidden = true;
      return;
    }
    status.hidden = false;
    if (write.state === 'rejected') {
      status.replaceChildren(el('span', '', write.reason));
      return;
    }
    let retry = status.querySelector('button');
    if (!retry) {
      retry = button('Retry reaction', 'reaction-retry', () => {
        const current = this.writes.get(id);
        if (current?.state === 'uncertain') void this.submit(id, current);
      });
      status.replaceChildren(el('span', '', 'Reaction wasn’t confirmed. '), retry);
    }
    retry.disabled = write.state === 'retrying';
    retry.textContent = retry.disabled ? 'Retrying…' : 'Retry';
  }

  /** @param {HTMLElement} row @param {string|null} [added] */
  updateRow(row, added = null) {
    const id = messageOf(row),
      data = this.batcher.cache.get(id),
      busy = this.locked(id);
    this.updatePills(row, data?.reactions || [], { busy, added });
    row.classList.toggle('has-reactions', Boolean(data?.reactions.length));
    for (const control of /** @type {NodeListOf<HTMLButtonElement>} */ (
      row.querySelectorAll('[data-reaction-add],[data-reaction-quick]')
    )) {
      setControlState(control, busy, Boolean(data));
      const emoji = control.dataset.reactionQuick;
      if (emoji)
        control.setAttribute('aria-pressed', String(Boolean(this.lookup(id, emoji)?.reacted)));
    }
    this.updateStatus(row, id);
  }
  /** A message can be on screen twice, in the channel and its open thread. @param {Set<string>} ids @param {string|null} [added] */
  updateRows(ids, added = null) {
    if (!ids.size) return;
    const changed = rows().filter((row) => ids.has(messageOf(row)));
    if (changed.length)
      keepMessagePosition(() => changed.forEach((row) => this.updateRow(row, added)), {
        onLayout: this.onLayout,
      });
  }

  /** @param {string} id @param {string} emoji */
  toggle(id, emoji) {
    if (this.locked(id) || !this.batcher.cache.has(id)) return;
    this.popovers.hide();
    const method = this.lookup(id, emoji)?.reacted ? 'DELETE' : 'PUT';
    void this.submit(id, { emoji, method });
  }

  /** @param {string} id @param {Intent} intent */
  beginWrite(id, { emoji, key, method }) {
    const { writes } = this;
    /** @type {Write} */
    const write = {
      emoji,
      key,
      method,
      state: writes.get(id)?.state === 'uncertain' ? 'retrying' : 'sending',
    };
    writes.set(id, write);
    this.updateRows(new Set([id]));
    return write;
  }

  /** @param {string} id @param {Intent} intent */
  async submit(id, { emoji, method, key = crypto.randomUUID() }) {
    const { writes, batcher } = this;
    const write = this.beginWrite(id, { emoji, key, method });
    try {
      const data = await this.api(`/messages/${encodeURIComponent(id)}/reactions`, {
        method,
        key,
        data: { emoji },
      });
      if (!valid(data) || data.message_id !== id) throw new Error('Unexpected reaction response.');
      if (writes.get(id) !== write) return;
      batcher.cache.set(id, data);
      writes.delete(id);
      batcher.failed.delete(id);
    } catch (error) {
      // Sign-out clears writes. Even an old 401 must not sign out the next identity.
      if (writes.get(id) !== write || unauthorized(error)) return;
      writes.set(id, failure(write, error));
    }
    this.finishWrite(id, method === 'PUT' ? emoji : null);
  }

  /** @param {string} id @param {string|null} added */
  finishWrite(id, added) {
    this.batcher.supersede(id);
    const outcome = this.writes.get(id);
    this.updateRows(new Set([id]), outcome ? null : added);
    if (outcome?.state === 'rejected') {
      this.batcher.failed.add(id);
      void this.refresh();
    }
  }

  // Chat sync passes refresh as a callback.
  refresh = () => {
    clearTimeout(this.scrollTimer);
    return this.batcher.refresh();
  };
  refreshAfterScroll() {
    clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(this.refresh, 150);
  }
  invalidate({ clear = false } = {}) {
    clearTimeout(this.scrollTimer);
    this.batcher.reset(clear);
    this.popovers.hide();
    if (clear) this.writes.clear();
  }
  needsRefresh() {
    return this.batcher.needsRefresh({ includeMissing: true });
  }
}

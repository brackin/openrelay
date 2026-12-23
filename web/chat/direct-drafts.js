// @ts-check
// Old DM replies kept their own composer drafts. Recover them without changing
// an uncertain send's original payload/key or overwriting another saved draft.
/** @import { Draft, Message, Thread } from '../types.js' */
import { el, button as domButton } from '../shared/dom.js';

/**
 * The open DM's drafts and loaded messages; valid says it is still open.
 * @typedef {{ thread: Thread | undefined, drafts: Map<string, Draft>, known: Map<string, Message>, valid: () => boolean }} DraftSource
 * @typedef {DraftSource & { keys: string[], mainKey: string, failed: boolean }} DraftContext
 */

/** A draft worth keeping: it has text or an unconfirmed send. @param {Draft | undefined} value @returns {value is Draft} */
const useful = (value) => Boolean(value?.text || value?.attempt);

// Skip a network request when a saved payload or loaded message identifies the DM.
/** @param {DraftContext} context @param {string} key @param {import('../shared/api-client.js').Api} api */
async function lookupThread(context, key, api) {
  const id = key.slice(6);
  const known =
    context.drafts.get(key)?.attempt?.data?.thread_id || context.known.get(id)?.thread_id;
  if (known) return known;
  try {
    return (await api('/messages/' + encodeURIComponent(id))).message.thread_id;
  } catch (error) {
    if (error.status !== 404) context.failed = true;
    return null;
  }
}

function draftOption(key, draft) {
  const text = draft.text || draft.attempt?.data?.content || 'Saved message';
  return new Option((draft.attempt ? 'Unconfirmed send: ' : '') + String(text).slice(0, 72), key);
}
export class DirectDraftRecovery {
  /** @type {DraftContext | null} */ context = null;
  row = el('div', 'direct-drafts');
  label = el('label', '', 'Saved drafts');
  select = el('select');
  /**
   * @param {{ container: HTMLElement, api: import('../shared/api-client.js').Api, save: () => void, onRestore: () => void,
   *   isSending: () => boolean }} options
   */
  constructor(options) {
    this.options = options;
    this.label.htmlFor = this.select.id = 'direct-saved-draft';
    this.button = domButton('Restore', 'text-button', () => {
      if (this.select.value) this.restore(this.select.value);
      else if (this.context?.valid() && !options.isSending()) void this.open(this.context);
    });
    this.row.hidden = true;
    this.row.append(this.label, this.select, this.button);
    options.container.prepend(this.row);
  }
  restore(key) {
    const { context, options } = this;
    if (!context?.valid() || options.isSending()) return;
    const value = context.drafts.get(key);
    if (!useful(value)) return;
    const previous = context.drafts.get(context.mainKey);
    context.drafts.set(context.mainKey, value);
    // Reuse the selected recovery slot when the composer already contains work.
    // Both drafts belong to this DM, and uncertain attempts remain byte-for-byte.
    if (useful(previous)) context.drafts.set(key, previous);
    else context.drafts.delete(key);
    options.save();
    this.refresh();
    options.onRestore();
  }

  refresh() {
    const { row, select, label, button, context: current } = this;
    if (!current?.valid()) {
      row.hidden = true;
      return;
    }
    const keys = current.keys.filter((key) => useful(current.drafts.get(key))),
      selected = select.value;
    row.hidden = !keys.length && !current.failed;

    select.replaceChildren(...keys.map((key) => draftOption(key, current.drafts.get(key))));
    if (keys.includes(selected)) select.value = selected;
    label.textContent = current.failed ? 'Some saved drafts could not be loaded.' : 'Saved drafts';
    select.hidden = !keys.length;
    button.textContent = keys.length ? 'Restore' : 'Retry';
    button.disabled = this.options.isSending();
  }

  close() {
    this.context = null;
    this.row.hidden = true;
    this.select.replaceChildren();
  }
  /** @param {DraftSource} source */
  async open(source) {
    this.close();
    const { thread, drafts, valid } = source;
    if (thread?.kind !== 'direct') return;
    /** @type {DraftContext} */
    const next = { ...source, keys: [], mainKey: 'thread:' + thread.id, failed: false };
    this.context = next;
    const stale = () => this.context !== next || !valid();
    // Legacy DMs used topic:<id>. Extra slots and anchored replies belong to threaded chats.
    const pending = [...drafts].filter(
      ([key, value]) => /^topic:[^:]+$/.test(key) && !value.anchor && useful(value),
    );
    for (const [key] of pending) {
      if (stale()) return;
      const threadId = await lookupThread(next, key, this.options.api);
      if (threadId === thread.id) next.keys.push(key);
    }
    if (stale()) return;
    if (!useful(drafts.get(next.mainKey)) && next.keys.length) this.restore(next.keys[0]);
    else this.refresh();
  }
}

// @ts-check
// Old DM replies kept their own composer drafts. Recover them without changing
// an uncertain send's original payload/key or overwriting another saved draft.
/** @import { Draft, Message, Thread } from './types.js' */
import { el, button as domButton } from './dom.js';

/**
 * The open DM's drafts and loaded messages; valid says it is still open.
 * @typedef {{ thread: Thread | undefined, drafts: Map<string, Draft>, known: Map<string, Message>, valid: () => boolean }} DraftSource
 * @typedef {DraftSource & { keys: string[], mainKey: string, failed: boolean }} DraftContext
 */

/**
 * The conversation a reply draft names without a lookup: its unconfirmed send's, or its loaded
 * message's.
 * @param {string} key @param {Draft} value @param {Map<string, Message>} known
 */
function knownThread(key, value, known) {
  return value.attempt?.data?.thread_id || known.get(key.slice(6))?.thread_id;
}
/**
 * @param {{ container: HTMLElement, api: import('./api-client.js').Api, save: () => void, onRestore: () => void,
 *   isSending: () => boolean }} options
 */
export function createDirectDraftRecovery({ container, api, save, onRestore, isSending }) {
  /** @type {DraftContext | null} */ let context = null;
  let generation = 0;
  const row = el('div', 'direct-drafts'),
    label = el('label', '', 'Saved drafts'),
    select = el('select');
  row.hidden = true;
  label.htmlFor = select.id = 'direct-saved-draft';
  const button = domButton('Restore', 'text-button', () => {
    if (!context?.valid() || isSending()) return;
    if (select.value) restore(select.value);
    else void open(context);
  });
  row.append(label, select, button);
  container.prepend(row);
  /** A draft worth keeping: it has text or an unconfirmed send. @param {Draft | undefined} value @returns {value is Draft} */
  const useful = (value) => Boolean(value?.text || value?.attempt);
  /** @param {string} key */
  function restore(key) {
    if (!context?.valid() || isSending()) return;
    const value = context.drafts.get(key);
    if (!useful(value)) return;
    const previous = context.drafts.get(context.mainKey);
    context.drafts.set(context.mainKey, value);
    // Reuse the selected recovery slot when the composer already contains work.
    // Both drafts belong to this DM, and uncertain attempts remain byte-for-byte.
    if (useful(previous)) context.drafts.set(key, previous);
    else context.drafts.delete(key);
    save();
    refresh();
    onRestore();
  }
  function refresh() {
    const current = context;
    if (!current?.valid()) {
      row.hidden = true;
      return;
    }
    const keys = current.keys.filter((key) => useful(current.drafts.get(key))),
      selected = select.value;
    row.hidden = !keys.length && !current.failed;
    select.replaceChildren(
      ...keys.map((key) => {
        const value = /** @type {Draft} keys lists only useful drafts. */ (current.drafts.get(key));
        return new Option(
          (value.attempt ? 'Unconfirmed send: ' : '') +
            String(value.text || value.attempt?.data?.content || 'Saved message').slice(0, 72),
          key,
        );
      }),
    );
    if (keys.includes(selected)) select.value = selected;
    label.textContent = current.failed ? 'Some saved drafts could not be loaded.' : 'Saved drafts';
    select.hidden = !keys.length;
    button.textContent = keys.length ? 'Restore' : 'Retry';
    button.disabled = isSending();
  }
  /**
   * Looks up which conversation a reply draft's message is in. Null when the lookup failed, which
   * is shown as a failure unless the message no longer exists.
   * @param {string} key @param {DraftContext} next
   */
  async function lookupThread(key, next) {
    try {
      return (await api('/messages/' + encodeURIComponent(key.slice(6)))).message.thread_id;
    } catch (error) {
      if (error.status !== 404) next.failed = true;
      return null;
    }
  }
  // Restores the first recovered draft into an empty composer, else offers the drafts.
  /** @param {DraftContext} next */
  function offer(next) {
    if (!useful(next.drafts.get(next.mainKey)) && next.keys.length) restore(next.keys[0]);
    else refresh();
  }
  /** @param {DraftSource} source */
  async function open({ thread, drafts, known, valid }) {
    const token = ++generation,
      stale = () => token !== generation || !valid();
    context = null;
    row.hidden = true;
    if (thread?.kind !== 'direct') return;
    /** @type {DraftContext} */
    const next = {
      thread,
      drafts,
      known,
      valid,
      keys: [],
      mainKey: 'thread:' + thread.id,
      failed: false,
    };
    context = next;
    const pending = [...drafts].filter(([key, value]) => key.startsWith('topic:') && useful(value));
    for (const [key, value] of pending) {
      if (stale()) return;
      const threadId = knownThread(key, value, known) || (await lookupThread(key, next));
      if (threadId === thread.id && !stale()) next.keys.push(key);
    }
    if (stale()) return;
    offer(next);
  }
  return {
    open,
    refresh,
    close() {
      generation++;
      context = null;
      row.hidden = true;
    },
  };
}

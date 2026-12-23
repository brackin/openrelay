// @ts-check
// Composer drafts: one per conversation ('thread:ID') and reply thread ('topic:ID'), with the
// recipients chosen and any uncertain send attempt, kept in identity-scoped tab storage so a
// session expiry keeps them. Sign-out clears them through draft-store.js.
/** @import { Draft } from '../types.js' */
/** @import { ChatState, PaneName } from './chat-state.js' */
import { readDraft } from './draft-store.js';
import { PANES } from './chat-state.js';

/** @param {ChatState} state */
function draftStorageKey(state) {
  return 'openrelay-drafts:' + state.me?.id;
}
/** @param {Draft} value */
function hasContent(value) {
  return Boolean(value.text || value.attempt || value.targets.length || value.manual);
}
/** An empty, explicitly targeted reply must still survive a reload. @param {Draft} value */
export function hasDraft(value) {
  return Boolean(value.anchor) || hasContent(value);
}
/** @param {ChatState} state */
export function saveDrafts(state) {
  if (!state.me) return;
  try {
    sessionStorage.setItem(
      draftStorageKey(state),
      JSON.stringify([...state.drafts].filter(([, d]) => hasDraft(d))),
    );
  } catch {
    /* Drafts remain in this open page if browser storage is unavailable. */
  }
}
// Keeps one stored draft that has text and a target list.
/** @param {ChatState} state @param {unknown} key @param {any} value */
function keepDraft(state, key, value) {
  if (
    typeof key !== 'string' ||
    !value ||
    typeof value.text !== 'string' ||
    !Array.isArray(value.targets)
  )
    return;
  // Discard retired reply fields, but keep an uncertain submitted
  // attempt untouched: its original payload may already be stored.
  delete value.replyTo;
  delete value.replyName;
  delete value.replySenderId;
  state.drafts.set(key, value);
}
/** @param {ChatState} state */
export function loadDrafts(state) {
  state.drafts = new Map();
  try {
    const raw = JSON.parse(readDraft(sessionStorage, draftStorageKey(state)) || '[]');
    for (const pair of Array.isArray(raw) ? raw : []) {
      if (Array.isArray(pair)) keepDraft(state, pair[0], pair[1]);
    }
    saveDrafts(state);
  } catch {
    /* An invalid browser draft never prevents sign-in. */
  }
}
// The pane's draft, created empty the first time; a pane with no conversation gets a throwaway.
/** @param {ChatState} state @param {PaneName} prefix @returns {Draft} */
export function draft(state, prefix) {
  const key = PANES[prefix].key(state);
  if (!key) return { text: '', targets: [] };
  let value = state.drafts.get(key);
  if (!value) {
    value = { text: '', targets: [], attempt: null };
    state.drafts.set(key, value);
  }
  return value;
}

/** Keep the current editor at the pane key. Park the other drafts by their exact parent.
 * @param {ChatState} state @param {string} key @param {Draft['anchor']} [anchor] */
export function switchReplyDraft(state, key, anchor) {
  const current = state.drafts.get(key);
  const previousId = current?.anchor?.id;
  if (previousId === anchor?.id) return;
  const parked = (id) => key + ':' + (id || 'root');
  if (current && hasContent(current)) state.drafts.set(parked(previousId), current);
  const slot = parked(anchor?.id);
  const next = state.drafts.get(slot) ?? { text: '', targets: [] };
  if (anchor) next.anchor = anchor;
  state.drafts.delete(slot);
  state.drafts.set(key, next);
}

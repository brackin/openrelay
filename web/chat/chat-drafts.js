// @ts-check
// Composer drafts: one per conversation ('thread:ID') and reply thread ('topic:ID'), with the
// recipients chosen and any uncertain send attempt, kept in identity-scoped tab storage so a
// session expiry keeps them. Sign-out clears them through draft-store.js.
/** @import { Draft } from '../types.js' */
/** @import { ChatState, PaneName } from './chat-state.js' */
import { PANES } from './chat-state.js';
import { clearDraftGroups, draftGroupPrefix } from './draft-store.js';

const GROUPED = '{"groups":1}';
const GROUP_THRESHOLD = 64 * 1024;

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
// A topic and its parked replies change together. Keep that move in one storage write.
/** @param {ChatState} state @param {string | null} edited */
function groupedDrafts(state, edited) {
  const entries = [...state.drafts].filter(
    ([key, value]) =>
      (!edited || key === edited || key.startsWith(edited + ':')) && hasDraft(value),
  );
  return Map.groupBy(entries, ([key]) => key.split(':', 2).join(':'));
}
/** @param {ChatState} state @param {Map<string, string>} saved @param {string | null} edited */
function saveGroups(state, saved, edited) {
  const prefix = draftGroupPrefix(state.me?.id);
  const groups = groupedDrafts(state, edited);
  for (const group of edited ? [edited] : saved.keys()) {
    if (groups.has(group) || !saved.has(group)) continue;
    sessionStorage.removeItem(prefix + group);
    saved.delete(group);
  }
  for (const [group, entries] of groups) {
    const raw = JSON.stringify(entries);
    if (saved.get(group) === raw) continue;
    sessionStorage.setItem(prefix + group, raw);
    saved.set(group, raw);
  }
}
// Until the last write succeeds the original array is authoritative, including after a crash.
// If quota prevents staging a second copy, keep saving the array until the next load.
/** @param {ChatState} state */
function splitDrafts(state) {
  const saved = new Map();
  try {
    clearDraftGroups(state.me?.id);
    saveGroups(state, saved, null);
    sessionStorage.setItem(draftStorageKey(state), GROUPED);
    state.draftGroups = { saved, retry: false };
  } catch {
    state.draftGroups = null;
    try {
      clearDraftGroups(state.me?.id);
    } catch {}
  }
}
/** @param {ChatState} state */
function saveArray(state) {
  const entries = [...state.drafts].filter(([, d]) => hasDraft(d));
  const raw = JSON.stringify(entries);
  if (state.draftGroups === undefined && entries.length > 1 && raw.length >= GROUP_THRESHOLD)
    splitDrafts(state);
  if (!state.draftGroups) sessionStorage.setItem(draftStorageKey(state), raw);
}
/** @param {ChatState} state @param {string | null} [edited] */
export function saveDrafts(state, edited = null) {
  if (!state.me) return;
  try {
    const groups = state.draftGroups;
    if (!groups) {
      saveArray(state);
      return true;
    }
    // Retry any unsaved change even if the user has since switched composers.
    saveGroups(state, groups.saved, groups.retry ? null : edited);
    groups.retry = false;
    return true;
  } catch {
    // Drafts remain in this open page if browser storage is unavailable.
    if (state.draftGroups) state.draftGroups.retry = true;
    return false;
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
  state.drafts.set(key, value);
}
/** @param {ChatState} state @param {string} raw */
function restoreDrafts(state, raw) {
  try {
    const items = JSON.parse(raw);
    for (const pair of Array.isArray(items) ? items : []) {
      if (Array.isArray(pair)) keepDraft(state, pair[0], pair[1]);
    }
    return true;
  } catch {
    return false;
  }
}
/** @param {ChatState} state */
function loadGroups(state) {
  const prefix = draftGroupPrefix(state.me?.id);
  state.draftGroups = { saved: new Map(), retry: false };
  for (const key of Object.keys(sessionStorage)) {
    if (!key.startsWith(prefix)) continue;
    const value = sessionStorage.getItem(key) || '[]';
    restoreDrafts(state, value);
    state.draftGroups.saved.set(key.slice(prefix.length), value);
  }
}
/** @param {ChatState} state */
export function loadDrafts(state) {
  state.drafts = new Map();
  state.draftGroups = undefined;
  try {
    const raw = sessionStorage.getItem(draftStorageKey(state)) || '[]';
    if (raw === GROUPED) return loadGroups(state);
    if (restoreDrafts(state, raw)) saveDrafts(state);
  } catch {
    /* Browser storage can be unavailable. */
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
  /** @param {string|undefined} id */
  const parked = (id) => key + ':' + (id || 'root');
  if (current && hasContent(current)) state.drafts.set(parked(previousId), current);
  const slot = parked(anchor?.id);
  const next = state.drafts.get(slot) ?? { text: '', targets: [] };
  if (anchor) next.anchor = anchor;
  state.drafts.delete(slot);
  state.drafts.set(key, next);
}

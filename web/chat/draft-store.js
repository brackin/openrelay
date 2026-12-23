// @ts-check
// Recover only the signed-in person's drafts. Never discard a retry record
// until its replacement has been persisted successfully.
const previousKeys = [
  ['openrelay-drafts:', 'agentpeerchat-drafts:'],
  ['openrelay-skill-draft:', 'agentpeerchat-skill-draft:'],
  ['openrelay.task-edits.v1:', 'relay.task-edits.v1:'],
];
/** @param {Pick<Storage,'getItem'|'setItem'> & Partial<Pick<Storage,'removeItem'>>} storage @param {string} key */
export function readDraft(storage, key) {
  const current = storage.getItem(key);
  if (current !== null) return current;
  const pair = previousKeys.find(([prefix]) => key.startsWith(prefix));
  if (!pair) return null;
  const old = pair[1] + key.slice(pair[0].length);
  const saved = storage.getItem(old);
  if (saved !== null) {
    try {
      storage.setItem(key, saved);
      storage.removeItem?.(old);
    } catch {
      // Read-only storage can still restore the editor.
    }
  }
  return saved;
}

export function forgetIdentityDrafts(id) {
  if (!id) return;
  try {
    globalThis.sessionStorage.removeItem('openrelay-agent-tests:' + id);
  } catch {}
  for (const [current, previous] of previousKeys) {
    const suffix = current.includes('task-edits') ? encodeURIComponent(id) : id;
    for (const key of [current, previous]) {
      try {
        globalThis.sessionStorage.removeItem(key + suffix);
      } catch {}
    }
  }
  for (const prefix of ['openrelay.drafts.', 'agentpeerchat.drafts.']) {
    try {
      globalThis.localStorage.removeItem(prefix + id);
    } catch {}
  }
}

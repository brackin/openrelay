// @ts-check
// Read and clear one signed-in identity's local drafts and pending task edits.
const SESSION_KEYS = [
  'openrelay-agent-tests:',
  'openrelay-drafts:',
  'openrelay-skill-draft:',
  'openrelay.task-edits.v1:',
];

/** @param {Pick<Storage,'getItem'>} storage @param {string} key */
export function readDraft(storage, key) {
  return storage.getItem(key);
}

export function forgetIdentityDrafts(id) {
  if (!id) return;
  for (const prefix of SESSION_KEYS) {
    const suffix = prefix.includes('task-edits') ? encodeURIComponent(id) : id;
    try {
      globalThis.sessionStorage.removeItem(prefix + suffix);
    } catch {}
  }
  try {
    globalThis.localStorage.removeItem('openrelay.drafts.' + id);
  } catch {}
}

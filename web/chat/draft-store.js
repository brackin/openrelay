// @ts-check
// Clear one signed-in identity's local drafts and pending task edits on sign-out.
const SESSION_KEYS = [
  'openrelay-agent-tests:',
  'openrelay-credential-requests:',
  'openrelay-drafts:',
  'openrelay-skill-draft:',
  'openrelay.task-edits.v1:',
];

/** @param {string|undefined} id */
export function draftGroupPrefix(id) {
  return 'openrelay-draft-group:' + encodeURIComponent(String(id)) + ':';
}

/** @param {string|undefined} id */
export function clearDraftGroups(id) {
  const prefix = draftGroupPrefix(id);
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  }
}

/** @param {string|undefined} id */
export function forgetIdentityDrafts(id) {
  if (!id) return;
  for (const prefix of SESSION_KEYS) {
    const suffix = prefix.includes('task-edits') ? encodeURIComponent(id) : id;
    try {
      globalThis.sessionStorage.removeItem(prefix + suffix);
    } catch {}
  }
  try {
    clearDraftGroups(id);
  } catch {}
  try {
    globalThis.localStorage.removeItem('openrelay.drafts.' + id);
  } catch {}
}

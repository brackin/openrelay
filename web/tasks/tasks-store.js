// @ts-check
// Persist only drafts and exact uncertain writes. Server task records remain
// authoritative, and a retry keeps its original revision and idempotency key.
import { readDraft } from '../chat/draft-store.js';
import { rejected } from '../shared/api-client.js';
/** A write that may have reached the server: retrying sends it again unchanged. @typedef {{ path: string, method: string, data: Record<string, any>, draft_scope: string }} Attempt */
/** @typedef {{ drafts: Record<string, any>, pending: Attempt | null }} State */
// The task writes a saved pending attempt may repeat.
const PENDING_PATH =
  /^\/tasks(?:\/tsk_[\w-]+(?:\/(?:accept|release|block|unblock|complete|reopen|archive))?)?$/;
// Preserve the session keys used by earlier builds, including chat-linked drafts.
function draftScope(taskId, context = {}) {
  return taskId ? 'task:' + taskId : 'new:' + JSON.stringify(context || {});
}
/**
 * A saved record's drafts. The former single draft is migrated without dropping its original
 * context.
 * @param {Record<string, any>} saved @returns {Record<string, any>}
 */
function savedDrafts(saved) {
  const drafts = saved.drafts && typeof saved.drafts === 'object' ? saved.drafts : {};
  if (saved.draft && typeof saved.draft === 'object')
    drafts[draftScope(saved.draft.task_id, saved.draft.context)] = saved.draft;
  return drafts;
}
/**
 * The drafts and pending write saved for an identity, or null when nothing valid is saved.
 * @param {Pick<Storage, 'getItem'|'setItem'>} storage @param {string} key @returns {State | null}
 */
function readSaved(storage, key) {
  const saved = JSON.parse(readDraft(storage, key) || 'null');
  if (
    !saved ||
    typeof saved !== 'object' ||
    (saved.pending && !PENDING_PATH.test(saved.pending.path))
  )
    return null;
  return { drafts: savedDrafts(saved), pending: saved.pending || null };
}
/** @param {Pick<Storage,'setItem'> | undefined} storage @param {string} key @param {State} state */
function writeSaved(storage, key, state) {
  try {
    if (!storage) throw new Error('Storage unavailable');
    storage.setItem(key, JSON.stringify(state));
  } catch {
    throw new Error(
      'Your edit is still here, but browser storage is unavailable. Copy it before leaving.',
    );
  }
}
// An explicit chat context only resumes its own draft. The generic New task button
// prefers a standalone draft, then the first unfinished creation from a message.
function creationDraft(drafts, context) {
  const scope = draftScope(null, context);
  const exact = drafts[scope];
  const saved =
    exact ||
    (Object.keys(context).length === 0 &&
      Object.values(drafts).find((item) => item?.value && !item.task_id));
  if (saved?.value && !saved.task_id) {
    const source = saved.context || context;
    return { draft: saved.value, draftScope: draftScope(null, source), context: source };
  }
  const draft = {
    title: '',
    description: '',
    thread_id: context.thread_id || null,
  };
  return { draft, draftScope: scope, context };
}

/** @param {State["drafts"]} drafts @param {{id:string} | null} task @param {Record<string, any>} [context] */
function editorDraft(drafts, task, context = {}) {
  if (!task) return creationDraft(drafts, context);
  const scope = draftScope(task.id);
  const saved = drafts[scope];
  const draft = saved?.task_id === task.id ? saved.value : null;
  return { draft: draft || task, draftScope: scope, context };
}

/** @param {State} state @param {Attempt} attempt */
function consumesDraft(state, attempt) {
  const draft = state.drafts[attempt.draft_scope];
  return (
    draft &&
    ((attempt.method === 'POST' && attempt.path === '/tasks' && !draft.task_id) ||
      (attempt.method === 'PATCH' && attempt.path === '/tasks/' + draft.task_id))
  );
}

// Access to sessionStorage itself can throw in a restricted browser. Reads
// still work, but no write may be sent if its retry record cannot be saved.
/** @param {{api:(path:string,options:any)=>Promise<any>,identity:{id:string,name?:string},storage?:Pick<Storage,'getItem'|'setItem'>}} options */
export function createTasksStore({ api, identity, storage }) {
  const key = 'openrelay.task-edits.v1:' + encodeURIComponent(identity.id);
  /** @type {State} */ let state = { drafts: {}, pending: null };
  try {
    storage ??= sessionStorage;
    state = readSaved(storage, key) || state;
  } catch {
    /* Empty storage does not block reads. */
  }
  let active = true;
  /** @param {State} next */
  function persist(next) {
    if (!active) return;
    writeSaved(storage, key, next);
    state = next;
  }
  async function send(attempt) {
    try {
      const result = await api(attempt.path, { method: attempt.method, data: attempt.data });
      const drafts = { ...state.drafts };
      if (consumesDraft(state, attempt)) delete drafts[attempt.draft_scope];
      persist({ drafts, pending: null });
      return result;
    } catch (error) {
      if (rejected(error)) persist({ ...state, pending: null });
      throw error;
    }
  }
  return {
    identity,
    draft: (/** @type {string | null} */ scope = null) =>
      scope ? state.drafts[scope] || null : Object.values(state.drafts)[0] || null,
    /** @param {{id:string} | null} task @param {Record<string, any>} [context] */
    editorDraft: (task, context) => editorDraft(state.drafts, task, context),
    pending: () => state.pending,
    invalidate: () => {
      active = false;
    },
    saveDraft(draft) {
      const scope = draftScope(draft.task_id, draft.context);
      persist({ ...state, drafts: { ...state.drafts, [scope]: draft } });
    },
    /** @param {string} path @param {Record<string, any>} data @param {{method?:string, scope?:string}} [options] */
    async mutate(path, data, { method = 'POST', scope } = {}) {
      if (state.pending)
        throw new Error('Retry your unconfirmed change before making another change.');
      const draft_scope = scope || draftScope(method === 'PATCH' ? path.split('/')[2] : null);
      const attempt = {
        path,
        method,
        data: { ...data, idempotency_key: crypto.randomUUID() },
        draft_scope,
      };
      persist({ ...state, pending: attempt });
      return send(attempt);
    },
    retry() {
      if (!state.pending) throw new Error('No change to retry.');
      return send(state.pending);
    },
  };
}

// @ts-check
// Persist only drafts and exact uncertain writes. Server task records remain
// authoritative, and a retry keeps its original revision and idempotency key.
import { rejected } from '../shared/api-client.js';
/** @import { Api } from '../shared/api-client.js' */
/** @import { Task, Message } from '../types.js' */
/** @import { Context, Editor } from './task-editor.js' */
/**
 * Retry an uncertain write unchanged, even after reloading the page.
 * @typedef {Record<string,unknown> & {result?:string,reason?:string,archived?:boolean}} Fields
 * @typedef {{path:string,method:'POST'|'PATCH',data:Fields & {idempotency_key:string},draft_scope:string}} Attempt
 * @typedef {{task:Task,message?:Message,changed:boolean,replayed:boolean}} SavedTask
 * @typedef {{task_id?:string|null, context?:Context, value:Editor['draft']}} SavedDraft
 * @typedef {{ drafts: Record<string, SavedDraft>, pending: Attempt | null }} State
 */
// The task writes a saved pending attempt may repeat.
const PENDING_PATH =
  /^\/tasks(?:\/tsk_[\w-]+(?:\/(?:accept|release|block|unblock|complete|reopen|archive))?)?$/;
// Preserve the session keys used by earlier builds, including chat-linked drafts.
/** @param {string|null|undefined} taskId @param {Context} [context] */
function draftScope(taskId, context = {}) {
  return taskId ? 'task:' + taskId : 'new:' + JSON.stringify(context || {});
}
/**
 * A saved record's drafts. The former single draft is migrated without dropping its original
 * context.
 * @param {Partial<State> & {draft?:SavedDraft}} saved @returns {State['drafts']}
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
  const saved = JSON.parse(storage.getItem(key) || 'null');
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
/** @param {State['drafts']} drafts @param {Context} context */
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

/** @param {State["drafts"]} drafts @param {Task | null} task @param {Context} [context] */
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

/** @param {SavedTask} result */
function hasTaskReceipt(result) {
  const task = result?.task;
  return (
    typeof task?.id === 'string' &&
    typeof task.title === 'string' &&
    task.title.length > 0 &&
    typeof result.changed === 'boolean' &&
    typeof result.replayed === 'boolean'
  );
}

/** The API returns a snapshot of the original operation, including on replay. A no-op keeps
 * the revision. A different task or revision cannot confirm this attempt.
 * @param {SavedTask} result @param {Attempt} attempt @param {string} actor
 */
function confirmsTask(result, { path, data }, actor) {
  if (!hasTaskReceipt(result)) return false;
  const { task } = result;
  if (typeof data.title === 'string' && data.title.trim() !== task.title) return false;
  if (path === '/tasks')
    return task.id.startsWith('tsk_') && task.requester_id === actor && task.revision === 1;
  return (
    task.id === path.split('/')[2] &&
    typeof data.expected_revision === 'number' &&
    task.revision === data.expected_revision + Number(result.changed)
  );
}

// Access to sessionStorage itself can throw in a restricted browser. Reads
// still work, but no write may be sent if its retry record cannot be saved.
/** @typedef {Pick<Storage,'getItem'|'setItem'>} DraftStorage */
/** @param {string} id @param {DraftStorage} [storage] */
function openEdits(id, storage) {
  const key = 'openrelay.task-edits.v1:' + encodeURIComponent(id);
  /** @type {State} */ let state = { drafts: {}, pending: null };
  try {
    storage ??= sessionStorage;
    state = readSaved(storage, key) || state;
  } catch {
    /* Empty storage does not block reads. */
  }
  return { state, save: /** @param {State} next */ (next) => writeSaved(storage, key, next) };
}

/** @typedef {{method?:Attempt["method"], scope?:string}} MutationOptions */
/** @param {string} path @param {Fields} data @param {MutationOptions} options @returns {Attempt} */
function newAttempt(path, data, { method = 'POST', scope }) {
  return {
    path,
    method,
    data: { ...data, idempotency_key: crypto.randomUUID() },
    draft_scope: scope || draftScope(method === 'PATCH' ? path.split('/')[2] : null),
  };
}

/** @param {{api:Api,identity:{id:string,name?:string},storage?:DraftStorage}} options */
export function createTasksStore({ api, identity, storage }) {
  const edits = openEdits(identity.id, storage);
  let state = edits.state;
  let active = true,
    sending = false;
  /** @param {State} next */
  function persist(next) {
    if (!active) return;
    edits.save(next);
    state = next;
  }
  /** @param {Attempt} attempt @returns {Promise<SavedTask>} */
  async function send(attempt) {
    if (!active) throw new Error('This session has ended. Reopen Tasks before trying again.');
    if (sending) throw new Error('A save is already in progress.');
    sending = true;
    const draft = state.drafts[attempt.draft_scope];
    try {
      const result = await api(attempt.path, { method: attempt.method, data: attempt.data });
      if (!confirmsTask(result, attempt, identity.id))
        throw new Error('Couldn’t confirm this task change. Retry the original save.');
      const drafts = { ...state.drafts };
      if (draft === drafts[attempt.draft_scope] && consumesDraft(state, attempt))
        delete drafts[attempt.draft_scope];
      persist({ drafts, pending: null });
      return result;
    } catch (error) {
      if (rejected(error)) persist({ ...state, pending: null });
      throw error;
    } finally {
      sending = false;
    }
  }
  return {
    identity,
    /** @param {Task | null} task @param {Context} [context] */
    editorDraft: (task, context) => editorDraft(state.drafts, task, context),
    pending: () => state.pending,
    invalidate: () => {
      active = false;
    },
    /** @param {SavedDraft} draft */
    saveDraft(draft) {
      const scope = draftScope(draft.task_id, draft.context);
      persist({ ...state, drafts: { ...state.drafts, [scope]: draft } });
    },
    /** @param {string} path @param {Fields} data @param {MutationOptions} [options] */
    async mutate(path, data, options = {}) {
      if (state.pending)
        throw new Error('Retry your unconfirmed change before making another change.');
      const attempt = newAttempt(path, data, options);
      persist({ ...state, pending: attempt });
      return send(attempt);
    },
    retry() {
      if (!state.pending) throw new Error('No change to retry.');
      return send(state.pending);
    },
  };
}

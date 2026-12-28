// @ts-check
// One open dialog and at most one write at a time. A changed store means the
// signed-in identity changed while a response was in flight.
import { $, $$, el } from '../shared/dom.js';
import { taskStatus } from './task-cards.js';
import { button } from './task-controls.js';
import { ACTIONS, permits } from './task-actions.js';
import { taskFields } from './task-editor.js';
import { editorRoster } from './task-roster.js';
import { readTask } from './task-refresh.js';
import { getChatMotion } from '../chat/chat-motion.js';
import { unauthorized } from '../shared/api-client.js';
import { submitKeys, submitKeyNames } from '../shared/submit-shortcut.js';
/** @import { Task } from '../types.js' */
/** @import { ActionName } from './task-actions.js' */
/** @import { Context } from './task-editor.js' */
/** @import { Fields, SavedTask } from './tasks-store.js' */
/** @import { TaskDirectory } from './task-roster.js' */
/** @import { Api, ApiError } from '../shared/api-client.js' */
/** @typedef {ReturnType<typeof import('./tasks-store.js').createTasksStore>} Store */
/** @param {ApiError} reason @param {boolean} uncertain @param {boolean} canReview */
function failureMessage(reason, uncertain, canReview) {
  if (uncertain) return 'The change wasn’t confirmed. Retry to finish the same change.';
  if (reason.code === 'invalid_task_context')
    return 'The conversation or assignment changed. Your draft is saved. Choose a current member or the workspace owner.';
  if (reason.status !== 409) return reason.message;
  return canReview
    ? 'This task changed. Your text is still here. Review the latest saved version before trying again.'
    : 'This task changed. Close this dialog and continue your saved edit to review its latest version.';
}

/** @param {HTMLDialogElement} node */
function controls(node) {
  return /** @type {NodeListOf<HTMLButtonElement | HTMLInputElement>} */ (
    node.querySelectorAll('button,input,select,textarea')
  );
}

/** @param {Dialog} parts @param {boolean} uncertain @param {boolean} conflict */
function restoreControls({ node, submit, retryOnly }, uncertain, conflict) {
  for (const control of controls(node)) {
    control.disabled =
      control.tagName !== 'BUTTON' && (uncertain || control.dataset.locked === 'true');
  }
  submit.textContent = uncertain ? 'Retry save' : 'Save';
  submit.disabled = conflict || (retryOnly && !uncertain);
}
/** @typedef {ReturnType<TaskDialogs['dialogShell']>} Dialog */
/** @param {Dialog} parts @param {string} label @param {{input:HTMLElement,id:string}} field */
function field({ error }, label, { input, id }) {
  const group = el('div', 'task-field');
  input.id = id;
  group.append(el('label', { for: id }, label), input);
  error.before(group);
}
/** @param {Dialog} parts @param {string} message */
function explain({ error }, message) {
  error.hidden = false;
  error.textContent = message;
}

export class TaskDialogs {
  busy = false;
  /** @type {((reload?: boolean) => void) | null} */ refreshEditor = null;
  /** @type {HTMLDialogElement | null} */ dialog = null;
  /** @type {HTMLElement|null} */ opener = null;
  /**
   * @param {{api:Api,getStore:()=>Store|null,directory:TaskDirectory,
   * tell:(message:string,error?:boolean)=>void,onPendingChange:()=>void,onSaved:(response:SavedTask)=>void,onConflict:()=>void}} options
   */
  constructor(options) {
    this.options = options;
  }

  reset() {
    this.busy = false;
    this.dismiss({ force: true });
  }

  refreshPeople() {
    this.refreshEditor?.();
  }

  assignmentLabel(/** @type {Task} */ task) {
    const id = task.accepted_by || task.requested_to;
    const recipient = id
      ? this.options.directory.personLabel(id)
      : task.available_to_agents
        ? 'Any agent'
        : '';
    return [taskStatus(task), recipient].filter(Boolean).join(' · ');
  }
  dismiss({ force = false } = {}) {
    if (this.busy && !force) return;
    this.refreshEditor = null;
    this.dialog?.close();
    this.dialog?.remove();
    this.dialog = null;
    if (!force && this.opener?.isConnected) this.opener.focus({ preventScroll: true });
    this.opener = null;
  }
  /** @param {string} heading @param {EventTarget | null} source */
  dialogShell(heading, source, label = heading) {
    this.dismiss();
    this.opener = source instanceof HTMLElement ? source : null;
    const copy = document.importNode($('template#task-dialog').content, true);
    const node = $('dialog', copy);
    const form = $('form', node);
    const error = $('.task-form-error', form);
    const submit = $('button[data-task-submit]', form);
    $('#task-dialog-title', node).textContent = heading;
    submit.textContent = label;
    this.dialog = node;
    for (const button of $$('[data-dismiss]', node))
      button.addEventListener('click', () => this.dismiss());
    node.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.dismiss();
    });
    document.body.append(node);
    return { node, form, error, submit, retryOnly: false };
  }
  /** @param {Dialog} parts @param {ApiError} reason @param {{uncertain:boolean, review?:()=>Promise<void>}} options */
  async recover(parts, reason, { uncertain, review }) {
    const { node, error } = parts;
    if (!node.isConnected) return this.options.tell(reason.message, true);
    const conflict = reason.status === 409 && !uncertain;
    restoreControls(parts, uncertain, conflict);
    explain(parts, failureMessage(reason, uncertain, Boolean(review)));
    if (!uncertain && reason.code === 'invalid_task_context') this.refreshEditor?.(true);
    if (!conflict || !review) return;
    try {
      await review();
    } catch {
      error.textContent += ' Couldn’t load the latest version.';
    }
  }

  // Capture the store when the form opens. A retry must reuse the exact saved payload and key.
  /** @param {Dialog} parts @param {HTMLElement} focus
   * @param {{store: Store, build?:()=>void | (()=>Promise<SavedTask>), review?:()=>Promise<void>}} options */
  show(parts, focus, { store, build, review }) {
    if (parts.form.querySelector('input:not([readonly]), textarea:not([readonly])')) {
      const verb = parts.submit.textContent.split(' ')[0].toLowerCase();
      const shortcut = el('span', 'task-submit-hint');
      shortcut.append(el('kbd', '', submitKeys()), ` to ${verb}`);
      $('footer', parts.form).prepend(shortcut);
      parts.submit.setAttribute('aria-keyshortcuts', submitKeyNames());
    }
    parts.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.busy || store !== this.options.getStore() || parts.node !== this.dialog) return;
      const run = store.pending() ? () => store.retry() : build?.();
      if (run) void this.finishWrite(parts, run, review);
    });
    this.present(parts, focus);
  }
  /** @param {Dialog} parts @param {HTMLElement} focus */
  present(parts, focus) {
    parts.node.showModal();
    focus.focus({ preventScroll: true });
    getChatMotion().open(parts.node);
  }

  /**
   * @param {Dialog} parts @param {() => Promise<SavedTask>} run @param {() => Promise<void>} [review]
   */
  async finishWrite(parts, run, review) {
    const store = this.options.getStore();
    if (!store) return;
    this.busy = true;
    for (const control of controls(parts.node)) control.disabled = true;
    parts.error.hidden = true;
    try {
      const response = await run();
      if (this.options.getStore() !== store) return;
      this.busy = false;
      this.dismiss({ force: true });
      this.options.onSaved(response);
    } catch (reason) {
      if (this.options.getStore() !== store) return;
      this.busy = false;
      if (unauthorized(reason)) return;
      this.options.onPendingChange();
      await this.recover(parts, reason, { uncertain: Boolean(store.pending()), review });
      if (reason.status === 409 && this.dialog === parts.node) this.options.onConflict();
    }
  }
  /** @param {Dialog} parts @param {string} taskId @param {(latest: Task, close: () => void) => Node[]} choices
   */
  async review({ node, error }, taskId, choices) {
    const store = this.options.getStore(),
      latest = await readTask(this.options.api, taskId);
    if (store !== this.options.getStore() || !node.isConnected) return;
    node.querySelector('.task-conflict-review')?.remove();
    const section = el('section', 'task-conflict-review');
    section.append(
      el('h3', '', 'Latest saved version'),
      el('strong', '', latest.title),
      ...choices(latest, () => section.remove()),
    );
    error.after(section);
  }
  /** @param {Dialog} parts @param {string} taskId @param {(latest: Task) => void} apply */
  reviewEdit(parts, taskId, apply) {
    return this.review(parts, taskId, (latest, close) => [
      el('p', '', latest.description || 'No description'),
      el('p', '', this.assignmentLabel(latest)),
      button('Keep my edits on this version', () => {
        apply(latest);
        close();
        explain(parts, 'Latest version reviewed. Save to apply your fields.');
        parts.submit.disabled = false;
      }),
    ]);
  }
  // A pending write must be retried using its exact payload before any other change.
  /** @param {EventTarget|null} source */
  writableStore(source) {
    const store = this.options.getStore();
    if (!store || this.busy) return null;
    if (!store.pending()) return store;
    this.openRetry(source);
    return null;
  }
  /** @param {HTMLFormElement} form @param {Store} store @param {{task:Task|null,context:Context,fields:ReturnType<typeof taskFields>}} editor */
  watchDraft(form, store, { task, context, fields }) {
    const saveDraft = () => {
      try {
        store.saveDraft({ task_id: task?.id || null, context, value: fields.data() });
      } catch (error) {
        this.options.tell(error.message, true);
      }
    };
    form.addEventListener('input', saveDraft);
    form.addEventListener('change', saveDraft);
    return saveDraft;
  }
  /** @param {Task | null} task @param {EventTarget | null} source
   * @param {{ context?: Context, focus?: 'title' | 'assignee' }} [options] */
  openEditor(task, source, { context: initialContext, focus = 'title' } = {}) {
    const store = this.writableStore(source);
    if (!store) return;
    const { draft, draftScope, context } = store.editorDraft(task, initialContext);
    const parts = this.dialogShell(
      task ? 'Edit task' : 'New task',
      source,
      task ? 'Save changes' : 'Create task',
    );
    const { node, form } = parts;
    node.classList.add('task-editor');

    const { api, directory } = this.options;
    const threadId = task?.thread_id || context.thread_id || draft.thread_id;
    const fields = taskFields(form, { task, draft, context }, directory);
    this.refreshEditor = editorRoster({
      fields,
      threadId,
      api,
      people: directory.people,
      getThread: directory.getThread,
      isCurrent: () => store === this.options.getStore() && this.dialog === node,
      isBusy: () => this.busy,
      pending: () => Boolean(store.pending()),
    });
    const saveDraft = this.watchDraft(form, store, { task, context, fields });
    const reviewLatest = task
      ? () =>
          this.reviewEdit(parts, task.id, (latest) => {
            fields.rebase(latest);
            saveDraft();
          })
      : undefined;

    this.refreshEditor();
    this.show(parts, fields[focus], {
      store,
      review: reviewLatest,
      build: () => {
        if (!fields.title.value.trim()) return fields.title.focus();
        const payload = fields.data();
        saveDraft();
        return () =>
          store.mutate(task ? '/tasks/' + task.id : '/tasks', payload, {
            method: task ? 'PATCH' : 'POST',
            scope: draftScope,
          });
      },
    });
  }
  /** @param {Dialog} parts @param {{taskId:string,action:ActionName,archived?:boolean}} options @param {(latest: Task) => void} approved
   */
  reviewAction(parts, { taskId, action, archived }, approved) {
    return this.review(parts, taskId, (latest, close) => [
      el('p', '', this.assignmentLabel(latest)),
      ...(latest.result || latest.blocked_reason || latest.description
        ? [el('p', '', latest.result || latest.blocked_reason || latest.description)]
        : []),
      permits(latest, action, { archived })
        ? button(
            'Use latest version',
            () => {
              approved(latest);
              close();
            },
            'task-button',
          )
        : el(
            'p',
            '',
            'This action is no longer available. Your text is still here to copy if you need it.',
          ),
    ]);
  }
  /** @param {Dialog} parts @param {string | undefined} savedText */
  savedText(parts, savedText) {
    if (savedText) {
      const saved = el('textarea');
      saved.value = savedText;
      saved.readOnly = true;
      saved.rows = 4;
      field(parts, 'Your saved text', { input: saved, id: 'task-retry-text' });
    }
  }
  /** @param {Store} store @param {EventTarget|null} source @param {string} text */
  reviewIncomplete(store, source, text) {
    const parts = this.dialogShell('Check your last change', source, 'Dismiss retry');
    parts.error.before(
      el(
        'p',
        '',
        'The saved request is incomplete. Check Tasks before starting another change. Copy any text you need. Dismissing this retry keeps your drafts.',
      ),
    );
    this.savedText(parts, text);
    parts.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (store !== this.options.getStore() || parts.node !== this.dialog) return;
      try {
        store.dismissDamagedRetry();
      } catch (error) {
        explain(parts, error.message);
        return;
      }
      this.dismiss();
      this.options.onPendingChange();
    });
    this.present(parts, parts.submit);
  }
  /** @param {EventTarget | null} source */
  openRetry(source) {
    const store = this.options.getStore();
    if (!store || this.busy) return;
    const attempt = store.pending();
    if (!attempt) return;
    if ('review' in attempt) return this.reviewIncomplete(store, source, attempt.review);
    const match = /^\/tasks\/(tsk_[\w-]+)\/(accept|release|unblock|complete|reopen|archive)$/.exec(
      attempt.path,
    );
    const parts = this.dialogShell('Finish your last change', source, 'Retry save');
    parts.retryOnly = true;
    parts.error.before(
      el(
        'p',
        '',
        'A previous save wasn’t confirmed. Retrying checks the same operation, without creating a duplicate.',
      ),
    );
    this.savedText(parts, attempt.data.result || attempt.data.reason);
    const action = /** @type {ActionName | undefined} */ (match?.[2]);
    const reviewLatest =
      match && action
        ? () =>
            this.reviewAction(
              parts,
              { taskId: match[1], action, archived: attempt.data.archived },
              (latest) =>
                this.openAction(action, source, { selected: latest, values: attempt.data }),
            )
        : undefined;

    this.show(parts, parts.submit, { store, review: reviewLatest });
  }
  /** @param {ActionName} action @param {EventTarget | null} source @param {{selected:Task,values?:Fields}} options */
  openAction(action, source, { selected, values = {} }) {
    const store = this.writableStore(source);
    if (!store) return;
    let task = selected;
    const { label, title = label, text: ask, note } = ACTIONS[action];
    const archived = typeof values.archived === 'boolean' ? values.archived : !task.archived,
      heading = title(task, archived);
    const parts = this.dialogShell(heading, source);
    parts.error.before(el('p', 'task-action-title', task.title));
    const text = el('textarea');
    if (ask) {
      text.required = true;
      text.rows = 4;
      text.maxLength = ask.max;
      text.value = values.result || values.reason || '';
      text.placeholder = ask.placeholder;
      field(parts, ask.label, { input: text, id: 'task-action-text' });
    } else parts.error.before(el('p', '', note));
    const reviewLatest = () =>
      this.reviewAction(parts, { taskId: task.id, action, archived }, (latest) => {
        task = latest;
        parts.submit.textContent = heading;
        parts.submit.disabled = false;
        parts.error.textContent = 'Latest version reviewed. Confirm to apply your change.';
      });

    this.show(parts, ask ? text : parts.submit, {
      store,
      review: reviewLatest,
      build: () => {
        const result = text.value.trim();
        if (ask && !result) return text.focus();
        const payload = {
          expected_revision: task.revision,
          ...(action === 'complete' ? { result } : action === 'archive' ? { archived } : {}),
        };
        return () => store.mutate('/tasks/' + task.id + '/' + action, payload);
      },
    });
  }
}

// @ts-check
// One open dialog and at most one write at a time. A changed store means the
// signed-in identity changed while a response was in flight.
import { el } from '../shared/dom.js';
import { taskStatus } from './task-cards.js';
import { button, iconButton } from './task-controls.js';
import { ACTIONS, permits } from './task-actions.js';
import { taskFields } from './task-editor.js';
import { editorRoster } from './task-roster.js';
import { getChatMotion } from '../chat/chat-motion.js';
import { unauthorized } from '../shared/api-client.js';
import { submitKeys, submitKeyNames } from '../shared/submit-shortcut.js';
/** @import {Task,ActionName} from './task-actions.js' */
/** @typedef {ReturnType<typeof import('./tasks-store.js').createTasksStore>} Store */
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

/** @param {HTMLDialogElement} node @param {boolean} uncertain */
function restoreControls(node, uncertain) {
  for (const control of controls(node)) {
    control.disabled =
      control.tagName !== 'BUTTON' && (uncertain || control.dataset.locked === 'true');
  }
}
/** @typedef {ReturnType<TaskDialogs['footer']>} Dialog */
/** @param {HTMLElement} form @param {string} label @param {{input:HTMLElement,id:string}} field */
function field(form, label, { input, id }) {
  const group = el('div', 'task-field'),
    title = el('label', '', label);
  input.id = id;
  title.htmlFor = id;
  group.append(title, input);
  form.append(group);
  return group;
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
   * @param {{api:(path:string)=>Promise<any>,getStore:()=>Store|null,
   * directory:{getThread:(id:string)=>any,me:()=>string|undefined,people:()=>any[],name:(id:string|null)=>string,face:(id:string|null)=>HTMLElement},
   * tell:(message:string,error?:boolean)=>void,onSaved:(response:any)=>void,onConflict:()=>void}} options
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
    const { name } = this.options.directory;
    return task.accepted_by
      ? `${name(task.accepted_by)} · accepted`
      : task.available_to_agents
        ? 'Any agent · Available for pickup'
        : task.requested_to
          ? `Requested from ${name(task.requested_to)}`
          : 'Unassigned';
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
  dialogShell(heading, source) {
    this.dismiss();
    this.opener = source instanceof HTMLElement ? source : null;
    const node = el('dialog', 'task-dialog', undefined, { 'aria-labelledby': 'task-dialog-title' }),
      head = el('header', 'task-dialog-heading'),
      form = el('form', 'task-form');
    head.append(
      el('h2', '', heading, { id: 'task-dialog-title' }),
      iconButton('Close task dialog', () => this.dismiss(), { symbol: 'close' }),
    );
    node.append(head, form);
    this.dialog = node;
    node.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.dismiss();
    });
    document.body.append(node);
    return { node, form };
  }
  /** @param {{ node: HTMLDialogElement, form: HTMLFormElement }} shell @param {string} label
   */
  footer(shell, label) {
    const error = el('p', 'task-form-error', undefined, { role: 'alert' }),
      foot = el('footer', 'task-dialog-footer'),
      actions = el('div', 'task-dialog-actions');
    const submit = el('button', 'task-button task-primary', label);
    submit.type = 'submit';
    submit.dataset.taskSubmit = 'true';
    error.hidden = true;
    actions.append(
      button('Cancel', () => this.dismiss(), 'task-button'),
      submit,
    );
    if (shell.form.querySelector('input:not([readonly]), textarea:not([readonly])')) {
      const verb = label.split(' ')[0].toLowerCase();
      const shortcut = el('span', 'task-submit-hint');
      shortcut.append(el('kbd', '', submitKeys()), document.createTextNode(` to ${verb}`));
      foot.append(shortcut);
      submit.setAttribute('aria-keyshortcuts', submitKeyNames());
    }
    foot.append(actions);
    shell.form.append(error, foot);
    return { ...shell, error, submit };
  }
  /** @param {Dialog} parts @param {any} reason @param {{uncertain:boolean, review?:()=>Promise<void>}} options */
  async recover(parts, reason, { uncertain, review }) {
    const { node, error, submit } = parts;
    if (!node.isConnected) return this.options.tell(reason.message, true);
    const conflict = reason.status === 409 && !uncertain;
    restoreControls(node, uncertain);
    explain(parts, failureMessage(reason, uncertain, Boolean(review)));
    submit.textContent = uncertain ? 'Retry save' : 'Save';
    submit.disabled = conflict;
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
   * @param {{store: Store, build?:()=>void | (()=>Promise<any>), review?:()=>Promise<void>}} options */
  show(parts, focus, { store, build, review }) {
    parts.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.busy || store !== this.options.getStore() || parts.node !== this.dialog) return;
      const run = store.pending() || !build ? () => store.retry() : build();
      if (run) void this.finishWrite(parts, run, review);
    });
    parts.node.showModal();
    focus.focus({ preventScroll: true });
    getChatMotion().open(parts.node);
  }

  /**
   * @param {Dialog} parts @param {() => Promise<any>} run @param {() => Promise<void>} [review]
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
      if (this.options.getStore() !== store || unauthorized(reason)) return;
      await this.recover(parts, reason, { uncertain: Boolean(store.pending()), review });
      if (reason.status === 409 && this.options.getStore() === store) this.options.onConflict();
    } finally {
      if (this.options.getStore() === store) this.busy = false;
    }
  }
  /** @param {Dialog} parts @param {string} taskId @param {(latest: Task, close: () => void) => Node[]} choices
   */
  async review({ node, error }, taskId, choices) {
    const store = this.options.getStore(),
      latest = (await this.options.api('/tasks/' + taskId)).task;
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
  writableStore(source) {
    const store = this.options.getStore();
    if (!store || this.busy) return null;
    if (!store.pending()) return store;
    this.openRetry(source);
    return null;
  }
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
  /** @param {Task | null} task @param {Record<string, any>} initialContext @param {EventTarget | null} source */
  openEditor(task, initialContext, source) {
    const store = this.writableStore(source);
    if (!store) return;
    const { draft, draftScope, context } = store.editorDraft(task, initialContext);
    const shell = this.dialogShell(task ? 'Edit task' : 'New task', source),
      { node, form } = shell;
    node.classList.add('task-editor');

    const { api, directory } = this.options;
    const { people, name, face } = directory;
    const threadId = task?.thread_id || context.thread_id || draft.thread_id;
    const fields = taskFields(form, { task, draft, context }, { name, face, me: directory.me() });
    this.refreshEditor = editorRoster({
      fields,
      threadId,
      api,
      people,
      getThread: directory.getThread,
      isCurrent: () => store === this.options.getStore() && this.dialog === node,
      isBusy: () => this.busy,
      pending: () => Boolean(store.pending()),
    });
    const saveDraft = this.watchDraft(form, store, { task, context, fields });
    const parts = this.footer(shell, task ? 'Save changes' : 'Create task');
    const reviewLatest = task
      ? () =>
          this.reviewEdit(parts, task.id, (latest) => {
            fields.rebase(latest);
            saveDraft();
          })
      : undefined;

    this.refreshEditor();
    this.show(parts, fields.title, {
      store,
      review: reviewLatest,
      build: () => {
        const payload = fields.data();
        if (!payload.title) return fields.title.focus();
        saveDraft();
        return () =>
          store.mutate(task ? '/tasks/' + task.id : '/tasks', payload, {
            method: task ? 'PATCH' : 'POST',
            scope: draftScope,
          });
      },
    });
  }
  /** @param {Dialog} parts @param {{taskId:string,action:ActionName,archived:boolean}} options @param {(latest: any) => void} approved
   */
  reviewAction(parts, { taskId, action, archived }, approved) {
    return this.review(parts, taskId, (latest, close) => [
      el('p', '', `${taskStatus(latest)} · ${this.assignmentLabel(latest)}`),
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
  /** @param {EventTarget | null} source */
  openRetry(source) {
    const store = this.options.getStore();
    if (!store || this.busy) return;
    const attempt = store.pending();
    if (!attempt) return;
    const match = /^\/tasks\/(tsk_[\w-]+)\/(accept|release|unblock|complete|reopen|archive)$/.exec(
      attempt.path,
    );
    const shell = this.dialogShell('Finish your last change', source);
    shell.form.append(
      el(
        'p',
        '',
        'A previous save wasn’t confirmed. Retrying checks the same operation, without creating a duplicate.',
      ),
    );
    if (attempt.data.result || attempt.data.reason) {
      const saved = el('textarea');
      saved.value = attempt.data.result || attempt.data.reason;
      saved.readOnly = true;
      saved.rows = 4;
      field(shell.form, 'Your saved text', { input: saved, id: 'task-retry-text' });
    }
    const parts = this.footer(shell, 'Retry save'),
      action = /** @type {ActionName | undefined} */ (match?.[2]);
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
  /** @param {ActionName} action @param {EventTarget | null} source @param {{selected:Task,values?:Record<string,any>}} options */
  openAction(action, source, { selected, values = {} }) {
    const store = this.writableStore(source);
    if (!store) return;
    let task = selected;
    const { label, title = label, text: ask, note } = ACTIONS[action];
    const archived = typeof values.archived === 'boolean' ? values.archived : !task.archived,
      heading = title(task, archived);
    const shell = this.dialogShell(heading, source);
    shell.form.append(el('p', 'task-action-title', task.title));
    const text = el('textarea');
    if (ask) {
      text.required = true;
      text.rows = 4;
      text.maxLength = ask.max;
      text.value = values.result || values.reason || '';
      text.placeholder = ask.placeholder;
      field(shell.form, ask.label, { input: text, id: 'task-action-text' });
    } else shell.form.append(el('p', '', note));
    const parts = this.footer(shell, heading);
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

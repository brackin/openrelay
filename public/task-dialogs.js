// @ts-check
// One open dialog and at most one write at a time. A changed store means the
// signed-in identity changed while a response was in flight.
import { el } from './dom.js';
import { taskStatus } from './task-cards.js';
import { button, iconButton } from './task-controls.js';
import { ACTIONS, permits } from './task-actions.js';
import { taskFields } from './task-editor.js';
import { editorRoster } from './task-roster.js';
import { getChatMotion } from './chat-motion.js';
import { unauthorized } from './api-client.js';
import { submitKeys, submitKeyNames } from './submit-shortcut.js';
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
/**
 * @param {{api:(path:string)=>Promise<any>,getStore:()=>Store|null,
 * directory:{getThread:(id:string)=>any,me:()=>string|undefined,people:()=>any[],name:(id:string|null)=>string,face:(id:string|null)=>HTMLElement},
 * tell:(message:string,error?:boolean)=>void,onSaved:(response:any)=>void,onConflict:()=>void}} options
 */
export function createTaskDialogs({ api, getStore, directory, tell, onSaved, onConflict }) {
  const { name, people, face } = directory;
  let busy = false;
  /** @type {((reload?: boolean) => void) | null} */ let refreshEditor = null;
  /** @type {HTMLDialogElement | null} */ let dialog = null;
  /** @type {HTMLElement|null} */ let opener = null;
  const assignmentLabel = (/** @type {Task} */ task) =>
    task.accepted_by
      ? `${name(task.accepted_by)} · accepted`
      : task.available_to_agents
        ? 'Any agent · Available for pickup'
        : task.requested_to
          ? `Requested from ${name(task.requested_to)}`
          : 'Unassigned';
  // Dialogs: one at a time, each a heading, a form, its error line and a footer.
  function dismiss({ force = false } = {}) {
    if (busy && !force) return;
    refreshEditor = null;
    const old = dialog;
    dialog = null;
    if (old) {
      old.close();
      old.remove();
    }
    if (!force && opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
  }
  /** @param {string} heading @param {EventTarget | null} source */
  function dialogShell(heading, source) {
    dismiss();
    opener = source instanceof HTMLElement ? source : null;
    const node = el('dialog', 'task-dialog', undefined, { 'aria-labelledby': 'task-dialog-title' }),
      head = el('header', 'task-dialog-heading'),
      form = el('form', 'task-form');
    head.append(
      el('h2', '', heading, { id: 'task-dialog-title' }),
      iconButton('Close task dialog', () => dismiss(), { symbol: 'close' }),
    );
    node.append(head, form);
    dialog = node;
    node.addEventListener('cancel', (event) => {
      event.preventDefault();
      dismiss();
    });
    document.body.append(node);
    return { node, form };
  }
  /**
   * Ends the form with its error line and footer. A dialog you type in says Command-Enter
   * submits it, which the page's shortcut does from any of its fields.
   * @param {{ node: HTMLDialogElement, form: HTMLFormElement }} shell @param {string} label
   */
  function footer(shell, label, verb = label.split(' ')[0].toLowerCase()) {
    const error = el('p', 'task-form-error', undefined, { role: 'alert' }),
      foot = el('footer', 'task-dialog-footer'),
      actions = el('div', 'task-dialog-actions');
    const submit = el('button', 'task-button task-primary', label);
    submit.type = 'submit';
    submit.dataset.taskSubmit = 'true';
    error.hidden = true;
    actions.append(
      button('Cancel', () => dismiss(), 'task-button'),
      submit,
    );
    if (shell.form.querySelector('input:not([readonly]), textarea:not([readonly])')) {
      const shortcut = el('span', 'task-submit-hint');
      shortcut.append(el('kbd', '', submitKeys()), document.createTextNode(` to ${verb}`));
      foot.append(shortcut);
      submit.setAttribute('aria-keyshortcuts', submitKeyNames());
    }
    foot.append(actions);
    shell.form.append(error, foot);
    return { ...shell, error, submit, foot };
  }
  /** @typedef {ReturnType<typeof footer>} Dialog */
  /** @param {Dialog} parts @param {HTMLElement} focus */
  function show({ node }, focus) {
    node.showModal();
    focus.focus({ preventScroll: true });
    getChatMotion().open(node);
  }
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

  /** @param {Dialog} parts @param {any} reason @param {{uncertain:boolean, review?:()=>Promise<void>}} options */
  async function recover(parts, reason, { uncertain, review }) {
    const { node, error, submit } = parts;
    if (!node.isConnected) return tell(reason.message, true);
    const conflict = reason.status === 409 && !uncertain;
    restoreControls(node, uncertain);
    explain(parts, failureMessage(reason, uncertain, Boolean(review)));
    submit.textContent = uncertain ? 'Retry save' : 'Save';
    submit.disabled = conflict;
    if (!uncertain && reason.code === 'invalid_task_context') refreshEditor?.(true);
    if (!conflict || !review) return;
    try {
      await review();
    } catch {
      error.textContent += ' Couldn’t load the latest version.';
    }
  }
  /**
   * Runs a write from a dialog. On success it closes and shows the result; on failure the dialog keeps its
   * text, and a revision conflict shows the latest saved version when the dialog can review it.
   * @param {Dialog} parts @param {() => Promise<any>} run @param {() => Promise<void>} [review]
   */
  async function finishWrite(parts, run, review) {
    const store = getStore();
    if (!store) return;
    busy = true;
    for (const control of controls(parts.node)) control.disabled = true;
    parts.error.hidden = true;
    try {
      const response = await run();
      if (getStore() !== store) return;
      busy = false;
      dismiss({ force: true });
      onSaved(response);
    } catch (reason) {
      if (getStore() !== store || unauthorized(reason)) return;
      await recover(parts, reason, { uncertain: Boolean(store.pending()), review });
      if (reason.status === 409 && getStore() === store) onConflict();
    } finally {
      if (getStore() === store) busy = false;
    }
  }
  /**
   * After a conflict, shows the latest saved version of a task above the dialog's choices.
   * @param {Dialog} parts @param {string} taskId @param {(latest: Task, close: () => void) => Node[]} choices
   */
  async function review({ node, error }, taskId, choices) {
    const store = getStore(),
      latest = (await api('/tasks/' + taskId)).task;
    if (store !== getStore() || !node.isConnected) return;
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
  function reviewEdit(parts, taskId, apply) {
    return review(parts, taskId, (latest, close) => [
      el('p', '', latest.description || 'No description'),
      el('p', '', assignmentLabel(latest)),
      button('Keep my edits on this version', () => {
        apply(latest);
        close();
        explain(parts, 'Latest version reviewed. Save to apply your fields.');
        parts.submit.disabled = false;
      }),
    ]);
  }
  // A pending write must be retried using its exact payload before any other change.
  function writableStore(source) {
    const store = getStore();
    if (!store || busy) return null;
    if (!store.pending()) return store;
    openRetry(source);
    return null;
  }
  function watchDraft(form, store, { task, context, fields }) {
    const saveDraft = () => {
      try {
        store.saveDraft({ task_id: task?.id || null, context, value: fields.data() });
      } catch (error) {
        tell(error.message, true);
      }
    };
    form.addEventListener('input', saveDraft);
    form.addEventListener('change', saveDraft);
    return saveDraft;
  }
  function editorThread(task, context, draft) {
    return task?.thread_id || context.thread_id || draft.thread_id;
  }
  /** @param {Task | null} task @param {Record<string, any>} initialContext @param {EventTarget | null} source */
  function openEditor(task = null, initialContext = {}, source = null) {
    const store = writableStore(source);
    if (!store) return;
    const { draft, draftScope, context } = store.editorDraft(task, initialContext);
    const shell = dialogShell(task ? 'Edit task' : 'New task', source),
      { node, form } = shell;
    node.classList.add('task-editor');
    const threadId = editorThread(task, context, draft);
    const fields = taskFields(form, { task, draft, context }, { name, face, me: directory.me() });
    refreshEditor = editorRoster({
      fields,
      threadId,
      api,
      people,
      getThread: directory.getThread,
      isCurrent: () => store === getStore() && dialog === node,
      isBusy: () => busy,
      pending: () => Boolean(store.pending()),
    });
    const saveDraft = watchDraft(form, store, { task, context, fields });
    const parts = footer(shell, task ? 'Save changes' : 'Create task', task ? 'save' : 'create');
    const reviewLatest = task
      ? () =>
          reviewEdit(parts, task.id, (latest) => {
            fields.rebase(latest);
            saveDraft();
          })
      : undefined;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (busy) return;
      const payload = fields.data();
      if (!payload.title) {
        fields.title.focus();
        return;
      }
      if (!store.pending()) saveDraft();
      void finishWrite(
        parts,
        () =>
          store.pending()
            ? store.retry()
            : store.mutate(
                task ? '/tasks/' + task.id : '/tasks',
                payload,
                task ? 'PATCH' : 'POST',
                draftScope,
              ),
        reviewLatest,
      );
    });
    refreshEditor();
    show(parts, fields.title);
  }
  /**
   * Reviews the latest version for a task action: its status, owner and text, and whether the action still applies.
   * @param {Dialog} parts @param {{taskId:string,action:ActionName,archived:boolean}} options @param {(latest: any) => void} approved
   */
  function reviewAction(parts, { taskId, action, archived }, approved) {
    return review(parts, taskId, (latest, close) => [
      el('p', '', `${taskStatus(latest)} · ${assignmentLabel(latest)}`),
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
  function openRetry(source) {
    const store = getStore();
    if (!store || busy) return;
    const attempt = store.pending();
    if (!attempt) return;
    const match = /^\/tasks\/(tsk_[\w-]+)\/(accept|release|unblock|complete|reopen|archive)$/.exec(
      attempt.path,
    );
    const shell = dialogShell('Finish your last change', source);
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
    const parts = footer(shell, 'Retry save'),
      action = /** @type {ActionName | undefined} */ (match?.[2]);
    const reviewLatest =
      match && action
        ? () =>
            reviewAction(
              parts,
              { taskId: match[1], action, archived: attempt.data.archived },
              (latest) => openAction(action, source, { selected: latest, values: attempt.data }),
            )
        : undefined;
    shell.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!busy) void finishWrite(parts, () => store.retry(), reviewLatest);
    });
    show(parts, parts.submit);
  }

  /** @param {ActionName} action @param {EventTarget | null} source @param {{selected:Task,values?:Record<string,any>}} options */
  function openAction(action, source, { selected, values = {} }) {
    const store = writableStore(source);
    if (!store) return;
    let task = selected;
    const { label, title = label, text: ask, note } = ACTIONS[action];
    const archived = typeof values.archived === 'boolean' ? values.archived : !task.archived,
      heading = title(task, archived);
    const shell = dialogShell(heading, source);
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
    const parts = footer(shell, heading);
    const reviewLatest = () =>
      reviewAction(parts, { taskId: task.id, action, archived }, (latest) => {
        task = latest;
        parts.submit.textContent = heading;
        parts.submit.disabled = false;
        parts.error.textContent = 'Latest version reviewed. Confirm to apply your change.';
      });
    shell.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (busy) return;
      const payload = {
        expected_revision: task.revision,
        ...(action === 'complete'
          ? { result: text.value.trim() }
          : action === 'archive'
            ? { archived }
            : {}),
      };
      if (ask && !text.value.trim()) {
        text.focus();
        return;
      }
      void finishWrite(
        parts,
        () =>
          store.pending()
            ? store.retry()
            : store.mutate('/tasks/' + task.id + '/' + action, payload),
        reviewLatest,
      );
    });
    show(parts, ask ? text : parts.submit);
  }

  return {
    openEditor,
    openAction,
    openRetry,
    refreshPeople: () => refreshEditor?.(),
    reset() {
      busy = false;
      dismiss({ force: true });
    },
  };
}

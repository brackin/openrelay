// @ts-check
// Editing a message you sent. Your own text messages get an Edit action beside Create task, in the
// desktop hover bar and the phone's floating bar. It swaps the text for an editor in the same
// place: Enter or Save saves, Shift+Enter adds a line, Escape or Cancel puts the text back, and
// focus then returns to the message's Edit action. One message is edited at a time. An edited
// message shows a quiet "edited" beside its time for everyone, with when in its tooltip.
/** @import { Message } from '../types.js' */
/** @import { Chat } from '../chat/chat-state.js' */
import { hasVisibleText, messageTooLong } from '../../scripts/shared/message-text.mjs';
import { unauthorized } from '../shared/api-client.js';
import { actionButton, actionSelector } from '../chat/chat-dom.js';
import { $, el, icon } from '../shared/dom.js';
import { composingKey } from '../shared/submit-shortcut.js';

const PENCIL = 'M4 20h4.5L19 9.5a2.1 2.1 0 0 0-3-3L5.5 17 4 20ZM14.5 8l3 3';

/** Whether the viewer may edit the message: an ordinary text message they sent. @param {Chat} chat @param {Message} message */
export function canEdit({ state }, message) {
  return Boolean(state.me) && message.sender_id === state.me?.id && message.type === 'text';
}
/** Whether a row has its editor open, so a render keeps it as it is. @param {Element | null | undefined} row */
export const isEditing = (row) => Boolean(row?.classList.contains('is-editing'));

/** The quiet "edited" beside a message's time, or nothing while it reads as sent. @param {Message} message */
export function editedLabel(message) {
  if (!message.edited_at) return [];
  const date = new Date(message.edited_at);
  if (!Number.isFinite(date.getTime())) return [];
  const label = el('span', 'message-edited', 'edited');
  label.title =
    'Edited ' + date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
  return [label];
}

// Focus returns to the copy that opened the editor, even if its row was re-rendered.
/** @param {Chat} chat @param {Message} message @param {boolean} desktop */
export function editButton(chat, message, desktop) {
  const action = desktop ? 'edit-message' : 'edit-message-touch';
  const control = actionButton(
    { action, id: message.id, text: '', className: 'message-edit-action' },
    () => openEditor(chat, message, control),
  );
  control.setAttribute('aria-label', 'Edit message');
  control.append(icon(PENCIL), el('span', '', 'Edit'));
  return control;
}

/** The Edit action of a message that is shown, after a render may have replaced its row. @param {string} action @param {string} id */
function editAction(action, id) {
  return [...document.querySelectorAll(actionSelector(action, id))].find(
    /** @returns {control is HTMLElement} */
    (control) => control instanceof HTMLElement && control.checkVisibility(),
  );
}
/**
 * One open editor: its message and row, the text it hides, its form and controls, and the Edit
 * action that opened it.
 * @typedef {{ chat: Chat, message: Message, row: HTMLElement, content: HTMLElement[], action: string,
 *   busy: boolean, epoch: number, attempt?: { key:string, text:string } } & ReturnType<typeof editorForm>} Editor
 */
/**
 * Opens the editor in place of the message's text. Another open editor with changes keeps focus
 * instead; one without changes closes.
 * @param {Chat} chat @param {Message} message @param {HTMLButtonElement} opener
 */
function openEditor(chat, message, opener) {
  const row = opener.closest('.message');
  if (!(row instanceof HTMLElement) || isEditing(row)) {
    row?.querySelector('textarea')?.focus();
    return;
  }
  const editing = chat.state.editor;
  if (editing?.row.isConnected) {
    const other = editing.field;
    if (other.value !== other.defaultValue) {
      other.focus();
      return;
    }
    cancelEditor(editing);
  }
  const body = $('.message-body', row);
  // The text and its Show more give way to the editor; the sender line and reactions stay.
  const content = /** @type {HTMLElement[]} */ (
    [...body.children].filter(
      (child) =>
        child instanceof HTMLElement && !child.matches('.message-meta, .message-reactions'),
    )
  );
  /** @type {Editor} */
  const editor = {
    chat,
    // Live updates mutate the transcript. Save against the version the author actually saw.
    message: { ...message },
    epoch: chat.state.epoch,
    row,
    content,
    action: /** @type {string} Edit actions carry one. */ (opener.dataset.action),
    busy: false,
    ...editorForm(message),
  };
  for (const node of content) node.hidden = true;
  body.insertBefore(editor.form, body.querySelector(':scope > .message-reactions'));
  row.classList.add('is-editing');
  chat.state.editor = editor;
  wireEditor(editor);
  const { field } = editor;
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
  editor.form.scrollIntoView({ block: 'nearest' });
}
/** Save is ready once there is text and no save is running. @param {Editor} editor */
function syncSave({ save, field, busy }) {
  save.disabled = busy || !hasVisibleText(field.value);
}
/** Enter saves and Shift+Enter adds a line; Escape and Cancel cancel. @param {Editor} editor */
function wireEditor(editor) {
  const { form, field, error } = editor;
  field.addEventListener('input', () => {
    error.hidden = true;
    syncSave(editor);
  });
  field.addEventListener('keydown', (event) => {
    if (composingKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelEditor(editor);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) form.requestSubmit();
    }
  });
  editor.cancel.addEventListener('click', () => cancelEditor(editor));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveEdit(editor);
  });
  syncSave(editor);
}
/** Escape and Cancel wait while a save is running. @param {Editor} editor */
function cancelEditor(editor) {
  if (!editor.busy) closeEditor(editor, null);
}
/**
 * Closes the editor, shows the text again with any saved change (and whatever else changed
 * while it was open), and returns focus to the Edit action that opened it
 * if the message is still on the page.
 * @param {Editor} editor @param {{ content: unknown, edited_at: string } | null} saved
 */
function closeEditor(editor, saved) {
  const { chat, message, row, content, form, action } = editor,
    shown = form.isConnected;
  form.remove();
  for (const node of content) node.hidden = false;
  row.classList.remove('is-editing');
  if (chat.state.editor === editor) chat.state.editor = null;
  chat.actions.applyEdits(saved ? [{ id: message.id, ...saved }] : []);
  if (shown) editAction(action, message.id)?.focus({ preventScroll: true });
}
/** A repeated key confirms the earlier commit, but another tab could have edited it since.
 * Re-read the current message before treating this retry as a success.
 * @param {Editor} editor @param {string} text
 */
async function submitEdit(editor, text) {
  const { chat, message, epoch } = editor;
  const path = `/messages/${encodeURIComponent(message.id)}`;
  if (editor.attempt?.text !== text) editor.attempt = { text, key: crypto.randomUUID() };
  let result;
  try {
    result = await chat.api(path, {
      method: 'PATCH',
      key: editor.attempt.key,
      expected: message.edited_at ?? '0',
      data: { content: text },
    });
  } catch (error) {
    if (error.code !== 'operation_applied' || epoch !== chat.state.epoch) throw error;
    result = await chat.api(path);
  }
  return confirmedEdit(result.message, message, text);
}

/** @param {Message | undefined} saved @param {Message} message @param {string} text */
function confirmedEdit(saved, message, text) {
  if (
    saved?.id !== message.id ||
    saved.sender_id !== message.sender_id ||
    saved.thread_id !== message.thread_id ||
    saved.content !== text ||
    typeof saved.edited_at !== 'string' ||
    !Number.isFinite(Date.parse(saved.edited_at))
  )
    throw new Error('Couldn’t confirm this edit. Check the current message before retrying.');
  return { content: saved.content, edited_at: saved.edited_at };
}

/** @param {import('../shared/api-client.js').ApiError} failure */
function editFailure(failure) {
  if (failure.code === 'version_conflict')
    return 'This message changed elsewhere. Copy your draft, then cancel to review the latest text.';
  return failure.message || 'Couldn’t save the change. Try again.';
}

/** Saves a changed text; unchanged text just closes. A refusal stays in the editor. @param {Editor} editor */
async function saveEdit(editor) {
  const { chat, epoch, field, save, error } = editor;
  const text = field.value;
  if (editor.busy || epoch !== chat.state.epoch || !hasVisibleText(text)) return;
  if (text === field.defaultValue) return closeEditor(editor, null);
  /** @param {string} reason */
  const fail = (reason) => {
    error.textContent = reason;
    error.hidden = false;
  };
  if (messageTooLong(text)) return fail('This message is too long. Shorten it before saving.');
  editor.busy = field.readOnly = true;
  save.textContent = 'Saving…';
  syncSave(editor);
  try {
    const saved = await submitEdit(editor, text);
    if (epoch !== chat.state.epoch) return;
    editor.busy = false;
    closeEditor(editor, saved);
  } catch (failure) {
    if (epoch !== chat.state.epoch) return;
    editor.busy = field.readOnly = false;
    if (unauthorized(failure)) return;
    save.textContent = 'Save';
    syncSave(editor);
    fail(editFailure(failure));
    field.focus({ preventScroll: true });
  }
}

/** The editor: the text, a hint, an error line, Cancel and Save. @param {Message} message */
function editorForm(message) {
  const form = el('form', { class: 'message-editor', 'aria-label': 'Edit message' });
  const hint = el(
    'span',
    'message-editor-hint',
    'Enter to save, Shift+Enter for a new line, Escape to cancel',
  );
  hint.id = 'message-editor-hint-' + message.id;
  const field = el(
    'textarea',
    {
      class: 'message-editor-field',
      'aria-label': 'Message text',
      'aria-describedby': hint.id,
      rows: '1',
    },
    null,
  );
  field.value = field.defaultValue = typeof message.content === 'string' ? message.content : '';
  const error = el('p', { class: 'message-editor-error', role: 'alert' });
  error.hidden = true;
  const cancel = el(
    'button',
    { class: 'secondary small message-editor-cancel', type: 'button' },
    'Cancel',
  );
  const save = el('button', { class: 'primary small message-editor-save', type: 'submit' }, 'Save');
  const footer = el('div', 'message-editor-footer');
  footer.append(hint, cancel, save);
  form.append(field, error, footer);
  return { form, field, cancel, save, error };
}

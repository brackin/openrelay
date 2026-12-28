// @ts-check
// The shared form dialog (#modal) and toast for the sign-in page and Settings → Workspace.
import { $, el, button } from './dom.js';
/** @typedef {(data: FormData, current: () => boolean) => Promise<unknown> | void} Action */
/** @type {{ action: Action | null, resolveSecret: (() => void) | null }} */
const modal = { action: null, resolveSecret: null };
const dialog = $('dialog#modal'),
  dismiss = $('button#modal-close'),
  submit = $('button#modal-submit');
/** @type {ReturnType<typeof setTimeout> | undefined} */
let toastTimer;
/** @param {string} message */
export function toast(message) {
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('#toast').hidden = true;
  }, 4500);
}
/**
 * @param {string} title
 * @param {string} description
 * @param {Action} [action]
 */
export function openModal(title, description, action = closeModal) {
  if (dialog.open) closeModal();
  $('#modal-title').textContent = title;
  $('#modal-description').textContent = description;
  submit.textContent = 'Create';
  submit.disabled = false;
  modal.action = action;
  dialog.showModal();
}
/** @template {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} T
 * @param {string} label @param {string} name @param {T} input */
export function field(label, name, input) {
  const wrapper = el('label', '', label);
  input.name = name;
  input.id = 'field-' + name;
  input.required = true;
  wrapper.append(input);
  $('#modal-fields').append(wrapper);
  return input;
}
export function closeModal() {
  modal.action = null;
  dialog.close();
  dismiss.hidden = false;
  $('#modal-fields').replaceChildren();
  $('#modal-error').textContent = '';
  const resolve = modal.resolveSecret;
  modal.resolveSecret = null;
  resolve?.();
}
dismiss.addEventListener('click', closeModal);
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  if (dismiss.hidden) {
    $('#modal-error').textContent = 'Save your key, then confirm to continue.';
    return;
  }
  closeModal();
});
const form = $('form#modal-form');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const action = modal.action;
  if (!action || submit.disabled) return;
  const current = () => modal.action === action;
  $('#modal-error').textContent = '';
  submit.disabled = true;
  try {
    await action(new FormData(form), current);
  } catch (error) {
    if (current()) $('#modal-error').textContent = error.message;
    else if (error.status !== 401) toast(error.message);
  } finally {
    if (current()) submit.disabled = false;
  }
});
/**
 * Shows a value to copy; resolves when the dialog closes.
 * @param {{ title: string, description: string, label: string, value: string, acknowledgement?: string }} secret
 * @returns {Promise<void>}
 */
export function showSecret({ title, description, label, value, acknowledgement }) {
  return new Promise((resolve) => {
    openModal(title, description);
    modal.resolveSecret = resolve;
    const box = field(label, 'secret', el('textarea'));
    box.value = value;
    box.readOnly = true;
    box.className = 'secret-box';
    const status = el('p', { role: 'status', class: 'secret-status' });
    const copy = button('Copy to clipboard', 'button secondary', async () => {
      $('#modal-error').textContent = '';
      try {
        await navigator.clipboard.writeText(box.value);
        status.textContent = 'Copied. Save it somewhere safe.';
      } catch {
        box.select();
        status.textContent = 'Copy the selected text manually.';
      }
    });
    $('#modal-fields').append(copy, status);
    submit.textContent = acknowledgement ?? 'Done';
    // A one-time sign-in key must stay available until its recipient confirms.
    if (acknowledgement) {
      dismiss.hidden = true;
      copy.focus();
    }
  });
}

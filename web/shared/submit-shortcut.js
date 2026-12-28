// @ts-check
// Command-Enter, or Control-Enter off a Mac, sends or saves from any field across the app. It
// submits the field's form through its submit button, or presses the button a field names in
// data-submit. A field that handles these keys itself, as the chat composer does, prevents their
// default first. Read-only and disabled fields are left alone, and so are buttons, which Enter
// already presses.

/** Whether this is a Mac, iPhone or iPad keyboard. */
export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);
/** The shortcut as a hint shows it. */
export const submitKeys = () => (isMac() ? '⌘↵' : 'Ctrl+Enter');
/** The shortcut as aria-keyshortcuts names it. */
export const submitKeyNames = () => (isMac() ? 'Meta+Enter' : 'Control+Enter');

/** Let input methods handle their own Enter and Escape keys. @param {KeyboardEvent} event */
export const composingKey = (event) => event.isComposing || event.keyCode === 229;

/** @param {KeyboardEvent} event */
const isSubmitKey = (event) =>
  event.key === 'Enter' &&
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey &&
  !composingKey(event);

/** The field the keys were typed in, unless it is read-only or disabled. @param {EventTarget | null} target */
function editable(target) {
  if (target instanceof HTMLSelectElement) return target.disabled ? null : target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
    return target.disabled || target.readOnly ? null : target;
  return null;
}

/** The button the shortcut presses for a field, if any. @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} field */
function submitterFor(field) {
  const named = field.dataset.submit;
  if (named) return /** @type {HTMLButtonElement | null} */ (document.getElementById(named));
  return (
    /** @type {HTMLButtonElement | null} */ (
      field.form?.querySelector('button[type="submit"], button:not([type])') ?? null
    )
  );
}

/** The field and button a Command-Enter acts on, if it is one. @param {KeyboardEvent} event */
function shortcutTarget(event) {
  if (event.defaultPrevented || !isSubmitKey(event)) return null;
  const field = editable(event.target),
    submit = field && submitterFor(field);
  return field && submit ? { field, submit } : null;
}

/** Wires the shortcut once for the page. */
export function wireSubmitShortcut() {
  document.addEventListener('keydown', (event) => {
    const target = shortcutTarget(event);
    if (!target) return;
    const { field, submit } = target;
    event.preventDefault();
    if (event.repeat || submit.disabled || submit.closest('[hidden]')) return;
    if (field.form && submit.form === field.form) field.form.requestSubmit(submit);
    else submit.click();
  });
}

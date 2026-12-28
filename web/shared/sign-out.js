// @ts-check
// Chat and Settings share the decision, but each page owns its session and draft cleanup.
import { $, button, el, returnFocus } from './dom.js';

/** @param {() => Promise<void>} signOut */
export function wireSignOut(signOut) {
  const trigger = $('button#logout');
  const dialog = el('dialog', {
    id: 'sign-out-dialog',
    'aria-labelledby': 'sign-out-title',
    'aria-describedby': 'sign-out-description',
  });
  const actions = el('div');
  const cancel = button('Cancel', { class: 'secondary', autofocus: '' }, () => dialog.close());
  const confirm = button('Sign out', 'primary', async () => {
    if (!dialog.open || trigger.disabled) return;
    dialog.close();
    // Chat treats an expired session as a request to discard drafts only after confirmation.
    trigger.disabled = true;
    try {
      await signOut();
    } finally {
      trigger.disabled = false;
      returnFocus(trigger);
    }
  });
  actions.append(cancel, confirm);
  dialog.append(
    el('h2', { id: 'sign-out-title' }, 'Sign out?'),
    el(
      'p',
      { id: 'sign-out-description' },
      'You’ll need your access key to get back in. Unsent drafts in this tab will be deleted.',
    ),
    actions,
  );
  document.body.append(dialog);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.addEventListener('click', () => dialog.showModal());
}

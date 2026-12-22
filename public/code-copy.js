// @ts-check
// A message's code blocks each get a copy button in their corner. It shows on hover or focus with
// a mouse and always on touch, turns into a check for a moment once copied, and selects the code
// when the clipboard is out of reach so it can still be copied by hand.
import { el, icon } from './dom.js';

const COPY =
    'M9 9V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3M6 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z',
  DONE = 'M5 12.5 9.5 17 19 7.5';

/** @param {HTMLButtonElement} copy @param {boolean} copied */
function show(copy, copied) {
  copy.replaceChildren(icon(copied ? DONE : COPY));
  copy.classList.toggle('is-copied', copied);
  copy.setAttribute('aria-label', copied ? 'Copied' : 'Copy code');
}

/** @param {HTMLElement} code */
function copyButton(code) {
  const copy = el('button', 'code-copy', undefined, { type: 'button', title: 'Copy code' });
  show(copy, false);
  copy.addEventListener('click', async (event) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(code.textContent || '');
      show(copy, true);
      setTimeout(() => show(copy, false), 1600);
    } catch {
      getSelection()?.selectAllChildren(code);
    }
  });
  return copy;
}

/** Frames each code block directly in parent with its copy button. @param {ParentNode} parent */
export function addCopyButtons(parent) {
  for (const code of parent.querySelectorAll(':scope > code.message-code-block')) {
    const frame = el('span', 'message-code-frame');
    code.replaceWith(frame);
    frame.append(code, copyButton(/** @type {HTMLElement} */ (code)));
  }
}

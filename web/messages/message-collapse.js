// @ts-check
// Long messages: a text message taller than about 14 lines shows its first ten under a soft
// fade, with Show more beneath it. The whole text stays in the page for search and assistive
// tech; only its height is limited. A message the reader opened stays open while the page lives,
// even when its row is rebuilt. Sizes are measured by one ResizeObserver, so a message that grows
// or a window that narrows is re-judged, and nothing is measured before it is laid out.
import { $$, el, icon } from '../shared/dom.js';

/** Taller than this many pixels (14 lines of 24px) folds; the fold shows 240px. */
const LONG = 336;
/** Message IDs the reader opened. @type {Set<string>} */
const opened = new Set();

/** @param {HTMLElement} content */
function toggleOf(content) {
  const next = content.nextElementSibling;
  return next instanceof HTMLButtonElement && next.classList.contains('message-expand')
    ? next
    : null;
}
/** @param {HTMLElement} content */
function makeToggle(content) {
  const toggle = el('button', 'message-expand');
  toggle.type = 'button';
  const chevron = icon('m6 9 6 6 6-6');
  chevron.classList.add('message-expand-icon');
  toggle.append(el('span', 'message-expand-label'), chevron);
  toggle.addEventListener('click', () => {
    const id = content.dataset.collapseId || '';
    const opening = !opened.has(id);
    if (opening) opened.add(id);
    else opened.delete(id);
    fit(content);
    // Folding a message whose top has scrolled away brings it back into view.
    if (!opening) content.closest('.message')?.scrollIntoView({ block: 'nearest' });
  });
  return toggle;
}
// Folds content that is long, unless opened, and keeps its toggle in step.
/** @param {HTMLElement} content @param {number} [height] */
function fit(content, height = content.scrollHeight) {
  let toggle = toggleOf(content);
  if (height <= LONG) {
    if (content.hasAttribute('data-collapsed')) delete content.dataset.collapsed;
    toggle?.remove();
    return;
  }
  const open = opened.has(content.dataset.collapseId || '');
  const collapsed = String(!open);
  if (toggle && content.dataset.collapsed === collapsed) return;
  if (!toggle) {
    toggle = makeToggle(content);
    content.after(toggle);
  }
  content.dataset.collapsed = collapsed;
  toggle.setAttribute('aria-expanded', String(open));
  /** @type {HTMLElement} makeToggle adds it. */ (
    toggle.querySelector('.message-expand-label')
  ).textContent = open ? 'Show less' : 'Show more';
}

// Measure a whole batch before writing. A toggle inserted between reads would
// force the browser to lay out the transcript again for each row.
/** @param {HTMLElement} content */
function measure(content) {
  return { content, height: content.scrollHeight };
}

// A split can change the number of lines before the observer runs. Settle the
// folds first, while the caller still has the selected message's scroll anchor.
/** @param {Element} list */
export function refitMessages(list) {
  const messages = Array.from($$('[data-collapse-id]', list), measure);
  for (const { content, height } of messages) fit(content, height);
}

// A row that left the page is let go, so rebuilt rows are not kept alive.
/** @type {ResizeObserver | null} */
const observer =
  typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries, resize) => {
        const measurements = [];
        for (const entry of entries) {
          const content = /** @type {HTMLElement} Observed below. */ (entry.target);
          if (!content.isConnected) {
            resize.unobserve(content);
            continue;
          }
          // A hidden channel has no width. Preserve its folds and reading position until it returns.
          if (entry.contentRect.width > 0) measurements.push(measure(content));
        }
        // Folding changes the observed height. Resume only those rows next frame so the
        // browser can paint the fold immediately without reporting a resize loop.
        /** @type {HTMLElement[]} */
        const changed = [];
        for (const { content, height } of measurements) {
          const folded = content.dataset.collapsed === 'true';
          fit(content, height);
          if (folded !== (content.dataset.collapsed === 'true')) {
            resize.unobserve(content);
            changed.push(content);
          }
        }
        if (changed.length)
          requestAnimationFrame(() => {
            for (const content of changed) if (content.isConnected) resize.observe(content);
          });
      })
    : null;

/**
 * Watches a message's text so it folds when long.
 * @param {HTMLElement} content @param {string} messageId
 */
export function collapseLong(content, messageId) {
  if (!observer) return;
  content.dataset.collapseId = messageId;
  observer.observe(content);
}

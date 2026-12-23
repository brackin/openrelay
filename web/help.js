// @ts-check
// In-page links work without a session or script. Mark the section as the reader moves.
import { createApiClient } from './shared/api-client.js';
import { watchPage } from './shared/pwa.js';
import { createInboxBadge } from './inbox/inbox-badge.js';

const api = createApiClient({ includeErrorCode: true });
const badge = createInboxBadge({ api });
watchPage(badge.refresh);
window.addEventListener('focus', badge.refresh);
api('/me')
  .then(({ principal }) => {
    badge.setIdentity(principal);
    return badge.refresh();
  })
  .catch(() => {});

const links = document.querySelectorAll('.help-contents a');
const headings = Array.from(document.querySelectorAll('.help-content h2'));
const header = document.querySelector('.topbar');
let current = -1;
let scheduled = false;
/** Find the last heading above the reading edge, including jumps via a fragment.
 * @param {number} edge */
function sectionAt(edge) {
  let low = 0,
    high = headings.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (headings[mid].getBoundingClientRect().top <= edge) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}

function trackSection() {
  scheduled = false;
  const top = header?.getBoundingClientRect().bottom ?? 0;
  let index = sectionAt(top + 24);
  if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1) {
    // Several links can land at the same scroll position on a short page.
    // Prefer the selected heading while it is fully visible below the toolbar.
    const target = document.querySelector('.help-content h2:target');
    if (target && target.getBoundingClientRect().top >= top) {
      index = headings.indexOf(target);
    } else if (window.scrollY > 0) index = links.length - 1;
  }
  if (current === index) return;
  links[current]?.removeAttribute('aria-current');
  links[index]?.setAttribute('aria-current', 'location');
  current = index;
}
function schedule() {
  if (!scheduled) requestAnimationFrame(trackSection);
  scheduled = true;
}
if (links.length) {
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  window.addEventListener('hashchange', schedule);
  void document.fonts.ready.then(schedule);
  schedule();
}

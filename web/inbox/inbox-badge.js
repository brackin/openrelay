// @ts-check
// Inbox badge: the unread count on every [data-inbox-badge] link to the Inbox, plus browser push
// restore for the signed-in human.
/** @import { Person } from '../types.js' */
import { $$, setText, setUnreadTitleCount } from '../shared/dom.js';
import { signedOut } from '../shared/api-client.js';
import { readNotifications } from './notification-page.js';
import { BrowserPush } from './browser-push.js';

/** @param {HTMLElement} label @param {number} count */
export function showBadgeCount(label, count, enabled = true) {
  label.hidden = !enabled || !count;
  setText(label, count > 99 ? '99+' : String(count));
}

/**
 * @param {{ api: import('../shared/api-client.js').Api, onPush?: () => unknown,
 *   onPushChange?: (status: import('./browser-push.js').PushStatus) => void }} options
 */
export function createInboxBadge({ api, onPush, onPushChange }) {
  /** @type {Person | null} The signed-in human; agents have no Inbox. */
  let identity = null;
  let order = 0;
  const push = new BrowserPush({
    api,
    onChange: onPushChange,
    onPush: () => void (onPush ?? refresh)(),
    onUnauthorized: signedOut,
  });
  /** @param {number} count */
  function show(count) {
    // A displayed page supersedes an older background badge request.
    order++;
    setUnreadTitleCount(identity ? count : 0);
    for (const badge of $$('[data-inbox-badge]')) {
      badge.hidden = !identity;
      badge.setAttribute('aria-label', count ? `Inbox, ${count} unread` : 'Inbox');
    }
    for (const label of $$('[data-inbox-count]')) showBadgeCount(label, count);
  }
  // Questions can remain open long after all addressed messages are read.
  /** @param {number} count */
  function showQuestions(count) {
    for (const badge of $$('[data-inbox-badge]')) {
      badge.toggleAttribute('data-open-questions', count > 0);
      if (count)
        badge.setAttribute(
          'aria-description',
          count === 1 ? '1 question needs you' : count + ' questions need you',
        );
      else badge.removeAttribute('aria-description');
    }
  }
  async function refresh() {
    if (!identity || document.hidden) return true;
    const request = ++order;
    try {
      const data = await readNotifications(api, identity.id);
      if (request === order) show(data.unread_count);
      return true;
    } catch (error) {
      if (request === order && (error.status === 401 || error.status === 409)) {
        setIdentity(null);
        signedOut(error);
      }
      return false;
    }
  }
  /** @param {Person | null} principal */
  function setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === identity?.id) return;
    identity = next;
    void push.setIdentity(next);
    show(0);
  }
  return { setIdentity, refresh, show, showQuestions, push };
}

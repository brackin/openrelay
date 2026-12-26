// @ts-check
// Inbox badge: the unread count on every [data-inbox-badge] link to the Inbox, plus browser push
// restore for the signed-in human.
/** @import { Person } from '../types.js' */
import { $, $$, setUnreadTitleCount } from '../shared/dom.js';
import { signedOut } from '../shared/api-client.js';
import { BrowserPush } from './browser-push.js';

/** @param {HTMLElement} label @param {number} count */
export function showBadgeCount(label, count, enabled = true) {
  label.hidden = !enabled || !count;
  label.textContent = count > 99 ? '99+' : String(count);
}

/**
 * @param {{ api: import('../shared/api-client.js').Api, onPush?: () => unknown,
 *   onPushChange?: (status: { state: string, message: string }) => void }} options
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
    setUnreadTitleCount(identity ? count : 0);
    for (const badge of $$('[data-inbox-badge]')) {
      badge.hidden = !identity;
      badge.setAttribute('aria-label', count ? `Inbox, ${count} unread` : 'Inbox');
      showBadgeCount($('[data-inbox-count]', badge), count);
    }
  }
  async function refresh() {
    if (!identity || document.hidden) return;
    const request = ++order;
    try {
      const data = await api(
        '/browser/notifications?limit=1&expected_principal_id=' + encodeURIComponent(identity.id),
      );
      if (request === order) show(data.unread_count);
    } catch (error) {
      if (request === order && (error.status === 401 || error.status === 409)) {
        setIdentity(null);
        signedOut(error);
      }
    }
  }
  /** @param {Person | null} principal */
  function setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === identity?.id) return;
    identity = next;
    order++;
    void push.setIdentity(next);
    show(0);
  }
  return { setIdentity, refresh, show, push };
}

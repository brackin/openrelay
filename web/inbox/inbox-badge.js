// @ts-check
// Inbox badge: the unread count on every [data-inbox-badge] link to the Inbox, plus browser push
// restore for the signed-in human.
/** @import { Person } from '../types.js' */
import { signedOut } from '../shared/api-client.js';
import { BrowserPush } from './browser-push.js';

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
    for (const badge of /** @type {NodeListOf<HTMLElement>} Badges are links and buttons. */ (
      document.querySelectorAll('[data-inbox-badge]')
    )) {
      badge.hidden = !identity;
      badge.setAttribute('aria-label', count ? `Inbox, ${count} unread` : 'Inbox');
      const label = /** @type {HTMLElement} Every badge holds its count. */ (
        badge.querySelector('[data-inbox-count]')
      );
      label.hidden = !count;
      label.textContent = count > 99 ? '99+' : String(count);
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

// Pages without the chat change stream refresh the count on return and every 30 seconds.
/** @param {{ refresh: () => Promise<unknown> }} badge */
export function watchInboxBadge(badge) {
  const refresh = () => {
    void badge.refresh();
  };
  setInterval(refresh, 30000);
  window.addEventListener('focus', refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', refresh);
}

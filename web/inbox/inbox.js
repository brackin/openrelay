// @ts-check
// Human Inbox: messages addressed to the signed-in human, with Unread/All filters, bounded
// paging, Mark all read and opening the exact message in chat.
import { getChatMotion } from '../chat/chat-motion.js';
import { $, $$, button, reconcileChildren, setText } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { dayDividers } from '../chat/chat-dom.js';
import { addEarlier, markNotifications, readNotifications } from './notification-page.js';
import { signedOut } from '../shared/api-client.js';
import { showBadgeCount } from './inbox-badge.js';

/**
 * @import { Person, NotificationItem } from '../types.js'
 * @import { Api, ApiError } from '../shared/api-client.js'
 * @import { NotificationPage } from './notification-page.js'
 * @typedef {{ container:HTMLElement, api:Api, avatar:(name:string, id:string)=>HTMLElement,
 *   onMenu:()=>void, badge: ReturnType<typeof import('./inbox-badge.js').createInboxBadge>, onOpen:(item:NotificationItem)=>Promise<unknown>,
 *   onRead:()=>Promise<void> }} InboxOptions
 */
const LIMIT = 100;
// What each filter says when it has no messages, and when it shows only the latest LIMIT.
const FILTERS = {
  unread: {
    title: 'You’re all caught up',
    empty: 'New messages sent to you will appear here.',
    limit: 'Showing the latest 100 unread messages. Read these to reveal earlier messages.',
  },
  all: {
    title: 'Your inbox is ready',
    empty: 'Direct messages and channel updates addressed to you will appear here.',
    limit: 'Showing the latest 100 messages.',
  },
};
// Where an item was sent: the conversation, or "Direct message" for a DM named after its sender,
// marked as a reply in a channel thread.
/** @param {NotificationItem} item */
function contextLabel(item) {
  const context =
    item.conversation.kind === 'direct' && item.conversation.title === item.sender.name
      ? 'Direct message'
      : item.conversation.title;
  return context + (item.topic_root_id && item.conversation.kind !== 'direct' ? ' · Reply' : '');
}
/** @param {HTMLButtonElement} row @param {NotificationItem} item */
function paintRow(row, item) {
  row.classList.toggle('is-unread', !item.read_at);
  setText($('strong', row), item.sender.name);
  setText($('.inbox-context', row), contextLabel(item));
  const time = $('time', row);
  setText(time, messageTime(item.created_at));
  if (time.dateTime !== item.created_at) {
    time.dateTime = item.created_at;
    time.title = new Date(item.created_at).toLocaleString();
  }
  setText($('.inbox-preview', row), item.preview);
  $('.inbox-unread-dot', row).hidden = Boolean(item.read_at);
  return row;
}

// Page reads belong to the selected filter. Mark all read belongs to the signed-in
// human and must settle even when the user switches filters during the write.
export class Inbox {
  /** @type {{id:string}|null} */
  identity = null;
  /** @type {Promise<boolean>|null} */
  loading = null;
  /** @type {NotificationPage|null} The snapshot shown to the reader. */
  page = null;
  /** @type {keyof typeof FILTERS} */
  filter = 'unread';
  queued = false;
  marking = false;
  /** @type {'latest'|'earlier'|null} */
  failedPage = null;
  /** @type {string|null} Only the original cutoff can be used by Retry. */
  retryThrough = null;

  /** @param {InboxOptions} options */
  constructor(options) {
    this.options = options;
    const { container } = options;
    this.container = container;
    /** @template {string} S @param {S} selector */
    this.find = (selector) => $(selector, container);
    this.list = this.find('.inbox-list');
    this.title = this.find('h1');
    this.filters = [...$$('button[data-inbox-filter]', container)];
    this.find('#inbox-open-nav').addEventListener('click', options.onMenu);
    this.find('button.inbox-mark').addEventListener(
      'click',
      () => void this.markAll(this.page?.latest_seq),
    );
    this.find('button.inbox-more').addEventListener('click', () => void this.refresh(true));
    this.find('.inbox-retry').addEventListener('click', () => {
      if (this.retryThrough) void this.markAll(this.retryThrough);
      else void this.refresh(this.failedPage === 'earlier');
    });
    for (const tab of this.filters)
      tab.addEventListener('click', () => {
        const next = tab.dataset.inboxFilter;
        if ((next !== 'unread' && next !== 'all') || next === this.filter) return;
        this.filter = next;
        this.clearPage();
        void this.refresh();
      });
  }

  /** @param {Person|null} principal */
  setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === this.identity?.id) return;
    this.identity = next && { id: next.id };
    this.filter = 'unread';
    this.marking = false;
    this.clearPage();
  }

  /** @param {boolean} visible */
  setVisible(visible) {
    const opening = this.container.hidden && visible;
    this.container.hidden = !visible;
    if (!visible) {
      this.loading = null;
      this.queued = false;
      return;
    }
    void this.refresh();
    if (opening) {
      getChatMotion(this.container.ownerDocument).open(this.container);
      this.title.focus({ preventScroll: true });
    }
  }

  clearPage() {
    this.find('.inbox-scroll').scrollTop = 0;
    this.page = null;
    this.list.replaceChildren();
    this.loading = null;
    this.queued = false;
    this.failedPage = this.retryThrough = null;
    this.render();
  }

  /** @param {ApiError} error */
  sessionEnded(error) {
    if (error.status !== 401 && error.status !== 409) return false;
    this.setIdentity(null);
    signedOut(
      Object.assign(new Error('Your sign-in changed. Reload Relay to continue.'), { status: 401 }),
    );

    return true;
  }

  refresh(more = false) {
    if (!this.identity) return Promise.resolve(false);
    // A background badge cannot replace the last page the reader actually saw.
    if (this.container.hidden) return this.options.badge.refresh();
    if (this.loading) {
      if (!more) this.queued = true;
      return this.loading;
    }
    return this.loadPage(this.identity.id, more);
  }

  /** @param {string} principal @param {boolean} more */
  loadPage(principal, more) {
    const current = this.page;
    const size = current ? current.items.length : 0;
    if (more && (!current?.has_more || size >= LIMIT)) return Promise.resolve(true);
    const earlier = more ? current : null;
    const work = readNotifications(this.options.api, principal, {
      before: earlier?.next_cursor,
      limit: earlier ? Math.min(20, LIMIT - size) : Math.max(20, size),
      unreadOnly: this.filter === 'unread',
    })
      .then((data) => {
        if (this.loading !== work) return false;
        this.page = earlier ? addEarlier(earlier, data) : data;
        if (!earlier) this.options.badge.show(data.unread_count);
        this.failedPage = null;
        return true;
      })
      .catch((error) => {
        if (this.loading === work && !this.sessionEnded(error))
          this.failedPage = earlier ? 'earlier' : 'latest';
        return false;
      })
      .finally(() => {
        if (this.loading !== work) return;
        this.loading = null;
        this.render({ rows: this.page !== current });
        if (this.queued) {
          this.queued = false;
          void this.refresh();
        }
      });
    this.loading = work;
    this.render();
    return work;
  }

  /** @param {string|undefined} through */
  async markAll(through) {
    const owner = this.identity;
    if (!owner || this.marking || !through || through === '0') return;
    this.marking = true;
    this.retryThrough = null;
    this.render();
    try {
      await markNotifications(this.options.api, owner.id, through);
      if (owner !== this.identity) return;
      // Discard any pre-write responses, including a new filter’s first page.
      this.loading = null;
      this.queued = false;
      await Promise.all([this.options.onRead(), this.refresh()]);
    } catch (error) {
      if (owner === this.identity && !this.sessionEnded(error)) this.retryThrough = through;
    } finally {
      if (owner === this.identity) {
        this.marking = false;
        this.render();
      }
    }
  }

  /** @param {string} id */
  rowFor(id) {
    const row = button('', 'inbox-item', async () => {
      const current = this.page?.items.find((item) => item.id === id);
      if (!current) return;
      const owner = this.identity;
      row.setAttribute('aria-busy', 'true');
      try {
        await this.options.onOpen(current);
      } finally {
        row.removeAttribute('aria-busy');
        if (owner === this.identity) this.render();
      }
    });
    row.dataset.inboxMessage = id;
    row.innerHTML =
      '<span class="inbox-avatar" aria-hidden="true"></span><span class="inbox-copy"><span class="inbox-item-heading"><strong></strong><span class="inbox-context"></span><time></time><span class="inbox-unread-dot" aria-hidden="true"></span></span><span class="inbox-preview"></span></span>';
    return row;
  }

  /** @param {string} error */
  renderToolbar(error) {
    const { filters, filter, marking, loading, identity, find } = this;
    const count = this.page ? this.page.unread_count : 0;
    for (const button of filters)
      button.setAttribute('aria-pressed', String(button.dataset.inboxFilter === filter));
    showBadgeCount(find('.inbox-unread-total'), count);
    const mark = find('button.inbox-mark');
    mark.disabled = !count || marking;
    setText($('.inbox-mark-label', mark), marking ? 'Marking…' : 'Mark all read');
    const notice = error || (!this.page ? 'Loading your inbox…' : '');
    const status = find('.inbox-status');
    setText(status, notice);
    status.hidden = !notice || !identity;
    find('.inbox-retry').hidden = !error || Boolean(loading) || marking;
  }

  /** @param {string} error @param {number} shown */
  renderFooter(error, shown) {
    const { page, filter, loading, find } = this;
    const capped = Boolean(page?.has_more) && shown >= LIMIT;
    const empty = find('.inbox-empty');
    empty.hidden = !page || Boolean(loading) || Boolean(error) || shown > 0;
    setText($('h2', empty), FILTERS[filter].title);
    setText($('p', empty), FILTERS[filter].empty);
    const more = find('button.inbox-more');
    more.hidden = !page?.has_more || capped;
    more.disabled = Boolean(loading);
    more.textContent = loading ? 'Loading…' : 'Show earlier';
    const limit = find('.inbox-limit');
    limit.hidden = !capped;
    setText(limit, FILTERS[filter].limit);
  }

  // A directory refresh can finish after the page. Build at most one icon
  // per sender and leave unchanged images mounted.
  refreshPeople() {
    if (this.container.hidden || !this.page) return;
    const senders = new Map(this.page.items.map((item) => [item.id, item.sender]));
    /** @type {Map<string,HTMLElement>} */
    const icons = new Map();
    for (const row of $$('button[data-inbox-message]', this.list)) {
      const sender = senders.get(row.dataset.inboxMessage ?? '');
      if (!sender) continue;
      const icon = icons.get(sender.id) ?? this.options.avatar(sender.name, sender.id);
      icons.set(sender.id, icon);
      const face = $('.inbox-avatar', row);
      if (!face.firstElementChild?.isEqualNode(icon)) face.replaceChildren(icon.cloneNode(true));
    }
  }

  renderRows() {
    const { list, page } = this;
    const previous = new Map(
      [...$$('button[data-inbox-message]', list)].map((row) => [row.dataset.inboxMessage, row]),
    );
    const dividerFor = dayDividers(list);

    /** @type {Element[]} */
    const nodes = [];
    page?.items.forEach((item) => {
      const divider = dividerFor(item);
      if (divider) nodes.push(divider);
      const row = previous.get(item.id) ?? this.rowFor(item.id);
      nodes.push(paintRow(row, item));
    });
    reconcileChildren(list, nodes);
    this.refreshPeople();
  }

  render({ rows = false } = {}) {
    const { list, container, page } = this;
    const focused = /** @type {Element} */ (document.activeElement),
      hadFocus = container.contains(focused);
    const error = this.retryThrough
      ? 'Couldn’t mark messages read. Try again.'
      : this.failedPage
        ? 'Couldn’t refresh your inbox.'
        : '';
    this.renderToolbar(error);
    list.setAttribute('aria-busy', String(Boolean(this.loading)));
    if (rows) this.renderRows();
    this.renderFooter(error, page?.items.length ?? 0);
    if (hadFocus && !container.hidden) this.restoreFocus(focused);
  }

  /** @param {Element} focused */
  restoreFocus(focused) {
    if (!focused.isConnected || focused.matches(':disabled') || !focused.getClientRects().length)
      this.title.focus({ preventScroll: true });
    else if (focused.matches('[data-inbox-message]') && document.activeElement !== focused)
      /** @type {HTMLElement} */ (focused).focus({ preventScroll: true });
  }
}

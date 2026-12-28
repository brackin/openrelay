// @ts-check
// Human Inbox: messages addressed to the signed-in human, with Unread/All filters, bounded
// paging, Mark all read and opening the exact message in chat.
import { getChatMotion } from '../chat/chat-motion.js';
import { $, $$, button, el, icon, reconcileChildren, setText } from '../shared/dom.js';
import { messageTime } from '../shared/time.js';
import { dayDividers } from '../chat/chat-dom.js';
import { addEarlier, markNotifications, readNotifications } from './notification-page.js';
import { signedOut } from '../shared/api-client.js';

/**
 * @import { Person, NotificationItem } from '../types.js'
 * @import { Api, ApiError } from '../shared/api-client.js'
 * @import { NotificationPage } from './notification-page.js'
 * @typedef {{ container:HTMLElement, api:Api, avatar:(name:string, id:string)=>HTMLElement,
 *   onMenu:()=>void, badge: ReturnType<typeof import('./inbox-badge.js').createInboxBadge>, onOpen:(item:NotificationItem)=>Promise<unknown>,
 *   onMessages:()=>void, onRead:()=>Promise<void> }} InboxOptions
 */
const LIMIT = 100;
// What each filter says when it has no messages, and when it shows only the latest LIMIT.
const FILTERS = {
  unread: {
    title: 'You’re all caught up',
    noMessages: 'No unread messages',
    empty: 'New messages sent to you will appear here.',
    limit: 'Showing the latest 100 unread messages. Read these to reveal earlier messages.',
  },
  all: {
    title: 'Your inbox is ready',
    noMessages: 'No messages yet',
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

// A burst in one channel can push a direct message off screen. Keep the latest message
// visible and preserve the reader’s open disclosure when more updates arrive.
/** @param {HTMLButtonElement[]} rows @param {string} title */
function earlierUpdates(rows, title) {
  const group =
    rows[0].closest('details') || rows.at(-1)?.closest('details') || el('details', 'inbox-updates');
  const summary = group.querySelector('summary') || el('summary');
  if (!summary.firstElementChild) {
    const chevron = icon('m4.5 3 3 3-3 3', '0 0 12 12');
    chevron.classList.add('disclosure-chevron');
    summary.append(chevron, el('span'));
  }
  setText($('span', summary), `${rows.length} earlier updates in ${title}`);
  if (rows.some((row) => row === document.activeElement)) group.open = true;
  reconcileChildren(group, [summary, ...rows]);
  return group;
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
    this.messages = this.find('#inbox-messages');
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
        if (next !== 'unread' && next !== 'all') return;
        const changed = next !== this.filter;
        this.filter = next;
        if (changed) this.clearPage();
        if (this.messages.hidden) options.onMessages();
        else if (changed) void this.refresh();
      });
  }

  /** @param {Person|null} principal */
  setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === this.identity?.id) return;
    this.identity = next && { id: next.id };
    this.filter = 'unread';
    this.marking = false;
    this.retryThrough = null;
    this.clearPage();
  }

  /** @param {boolean} visible */
  setVisible(visible, waiting = false) {
    const opening = this.container.hidden && visible;
    this.container.hidden = !visible;
    this.messages.hidden = waiting;
    this.find('#waiting-panel').hidden = !waiting;
    this.renderFilters();
    if (!visible || waiting) {
      this.loading = null;
      this.queued = false;
    } else void this.refresh();
    if (opening) {
      getChatMotion(this.container.ownerDocument).open(this.container);
      this.title.focus({ preventScroll: true });
    }
  }

  clearPage() {
    this.renderFilters();
    this.messages.scrollTop = 0;
    this.page = null;
    this.list.replaceChildren();
    this.loading = null;
    this.queued = false;
    this.failedPage = null;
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
    if (this.container.hidden || this.messages.hidden) return this.options.badge.refresh();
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
    const row = button('', 'inbox-row inbox-item', async () => {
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

  renderFilters() {
    const waiting = this.messages.hidden;
    this.find('#waiting-link').setAttribute('aria-pressed', String(waiting));
    for (const button of this.filters)
      button.setAttribute(
        'aria-pressed',
        String(!waiting && button.dataset.inboxFilter === this.filter),
      );
  }

  /** @param {string} error */
  renderToolbar(error) {
    const { marking, loading, identity, find } = this;
    const count = this.page ? this.page.unread_count : 0;
    const mark = find('button.inbox-mark');
    mark.hidden = !count;
    mark.disabled = !count || marking;
    setText($('.inbox-mark-label', mark), marking ? 'Marking…' : 'Mark all read');
    const notice = error || (!this.page ? 'Loading your inbox…' : '');
    const status = find('.inbox-status');
    setText(status, notice);
    status.hidden = !notice || !identity;
    find('.inbox-retry').hidden = !error || Boolean(loading) || marking;
  }

  // Finishing the unread list doesn't mean every question has been answered.
  renderEmptyCopy() {
    const empty = this.find('.inbox-empty'),
      copy = FILTERS[this.filter],
      hasQuestion = !this.find('#waiting-preview').hidden;
    empty.classList.toggle('has-question', hasQuestion);
    setText($('h2', empty), copy.title);
    setText($('p', empty), hasQuestion ? copy.noMessages : copy.empty);
  }

  /** @param {string} error @param {number} shown */
  renderFooter(error, shown) {
    const { page, filter, loading, find } = this;
    const capped = Boolean(page?.has_more) && shown >= LIMIT;
    find('.inbox-empty').hidden = !page || Boolean(loading) || Boolean(error) || shown > 0;
    this.renderEmptyCopy();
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
    if (this.container.hidden || this.messages.hidden || !this.page) return;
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
    /** @type {HTMLButtonElement[]} */
    let run = [];
    let thread = '',
      title = '';
    const flush = () => {
      if (run.length >= 3) nodes.push(run[0], earlierUpdates(run.slice(1), title));
      else nodes.push(...run);
      run = [];
    };
    for (const item of page?.items ?? []) {
      const divider = dividerFor(item);
      if (divider || item.thread_id !== thread) flush();
      if (divider) nodes.push(divider);
      // DMs and the unfiltered chronological history always stay flat.
      thread = this.filter === 'unread' && item.conversation.kind === 'group' ? item.thread_id : '';
      title = item.conversation.title;
      run.push(paintRow(previous.get(item.id) ?? this.rowFor(item.id), item));
    }
    flush();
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

// @ts-check
// Human Inbox: messages addressed to the signed-in human, with Unread/All filters, bounded
// paging, Mark all read and opening the exact message in chat. It reads like the transcript: one
// heading with the filters, rows under day dividers, and mentions marked in each preview.
import { getChatMotion } from './chat-motion.js';
import { button, reconcileChildren } from './dom.js';
import { shortDate } from './time.js';
import { dayDivider, messageDay } from './chat-messages.js';
import { linkMentions } from './mention-links.js';
import { appendPage } from './paged-feed.js';
import { signedOut } from './api-client.js';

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
function timeLabel(value) {
  const date = new Date(value),
    today = new Date();
  if (!Number.isFinite(date.getTime())) return '';
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : shortDate(date, today);
}

// Where an item was sent: the conversation, or "Direct message" for a DM named after its sender,
// marked as a reply in a channel thread.
function contextLabel(item) {
  const context =
    item.conversation.kind === 'direct' && item.conversation.title === item.sender.name
      ? 'Direct message'
      : item.conversation.title;
  return context + (item.topic_root_id && item.conversation.kind !== 'direct' ? ' · Reply' : '');
}
// Shows an item in its row: sender, avatar, context, time, preview and unread state.
function paintRow(row, item, { avatar, members, renamed }) {
  const face = row.querySelector('.inbox-avatar');
  row.classList.toggle('is-unread', !item.read_at);
  const icon = avatar(item.sender.name, item.sender.id);
  if (!face.firstElementChild?.isEqualNode(icon)) face.replaceChildren(icon);
  row.querySelector('strong').textContent = item.sender.name;
  row.querySelector('.inbox-context').textContent = contextLabel(item);
  const time = row.querySelector('time');
  time.textContent = timeLabel(item.created_at);
  time.dateTime = item.created_at;
  time.title = new Date(item.created_at).toLocaleString();
  const preview = row.querySelector('.inbox-preview');
  if (renamed || preview.textContent !== item.preview) {
    preview.textContent = item.preview;
    linkMentions(preview, members);
  }
  row.querySelector('.inbox-unread-dot').hidden = Boolean(item.read_at);
  return row;
}

// Page reads belong to the selected filter. Mark all read belongs to the signed-in
// human and must settle even when the user switches filters during the write.
export class Inbox {
  /** @type {{id:string}|null} */
  identity = null;
  /** @type {Promise<boolean>|null} */
  loading = null;
  /** @type {any[]|null} Null until the first page arrives. */
  items = null;
  /** @type {string|null} */
  cursor = null;
  filter = 'unread';
  queued = false;
  count = 0;
  latest = '0';
  marking = false;
  loadError = '';
  markError = '';
  openError = '';
  memberNames = '';

  constructor(options) {
    this.options = options;
    const { container } = options;
    this.container = container;
    this.find = (selector) => container.querySelector(selector);
    this.list = this.find('.inbox-list');
    this.title = this.find('h1');
    this.filters = [...container.querySelectorAll('[data-inbox-filter]')];
    this.find('#inbox-open-nav').addEventListener('click', options.onMenu);
    this.find('.inbox-mark').addEventListener('click', () => void this.markAll());
    this.find('.inbox-more').addEventListener('click', () => void this.refresh(true));
    this.find('.inbox-retry').addEventListener('click', () => {
      this.openError = '';
      if (this.markError) void this.markAll();
      else void this.refresh();
    });
    for (const tab of this.filters)
      tab.addEventListener('click', () => {
        if (this.filter === tab.dataset.inboxFilter) return;
        this.filter = tab.dataset.inboxFilter;
        this.clearPage();
        void this.refresh();
      });
  }

  setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === this.identity?.id) return;
    this.identity = next && { id: next.id };
    this.filter = 'unread';
    this.count = 0;
    this.latest = '0';
    this.marking = false;
    this.options.onCount(0);
    this.clearPage();
  }

  setVisible(visible) {
    const opening = this.container.hidden && visible;
    this.container.hidden = !visible;
    if (!visible) {
      this.openError = '';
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
    this.items = null;
    this.cursor = null;
    this.loading = null;
    this.queued = false;
    this.loadError = this.markError = this.openError = '';
    this.render();
  }

  sessionEnded(error) {
    if (error.status !== 401 && error.status !== 409) return false;
    this.setIdentity(null);
    signedOut(
      Object.assign(new Error('Your sign-in changed. Reload Relay to continue.'), { status: 401 }),
    );

    return true;
  }

  pageParams(more, size, principalId) {
    // A hidden, previously loaded Inbox only needs its badge updated.
    const countOnly = !more && this.container.hidden && this.items !== null;
    const limit = more ? Math.min(20, LIMIT - size) : Math.max(20, size);
    const params = new URLSearchParams({ limit: countOnly ? '1' : String(limit) });
    if (more) params.set('before', String(this.cursor));
    if (this.filter === 'unread') params.set('unread_only', 'true');
    params.set('expected_principal_id', principalId);

    return { params, countOnly };
  }

  refresh(more = false) {
    if (!this.identity) return Promise.resolve(false);
    if (this.loading) {
      if (!more) this.queued = true;
      return this.loading;
    }
    const size = this.items?.length ?? 0;
    if (more && (!this.cursor || size >= LIMIT)) return Promise.resolve(true);
    const { params, countOnly } = this.pageParams(more, size, this.identity.id);
    this.loadError = '';
    const work = this.options
      .api('/browser/notifications?' + params)
      .then((data) => {
        if (this.loading !== work) return false;
        // Older pages cannot advance the snapshot used by Mark all read.
        if (!more) {
          this.count = data.unread_count;
          this.latest = data.latest_seq;
          this.options.onCount(this.count);
        }
        if (!countOnly) {
          this.items = more ? appendPage(this.items ?? [], data.items).slice(0, LIMIT) : data.items;
          this.cursor = data.has_more ? data.next_cursor : null;
        }
        return true;
      })
      .catch((error) => {
        if (this.loading === work && !this.sessionEnded(error))
          this.loadError = 'Couldn’t refresh your inbox.';
        return false;
      })
      .finally(() => {
        if (this.loading !== work) return;
        this.loading = null;
        this.render();
        if (this.queued) {
          this.queued = false;
          void this.refresh();
        }
      });
    this.loading = work;
    this.render();
    return work;
  }

  async markAll() {
    const owner = this.identity;
    if (!owner || this.marking || !this.count) return;
    this.marking = true;
    this.markError = '';
    this.render();
    try {
      await this.options.api('/browser/notifications/read', {
        method: 'POST',
        data: { through_seq: this.latest, expected_principal_id: owner.id },
      });
      if (owner !== this.identity) return;
      // Discard any pre-write responses, including a new filter's first page.
      this.loading = null;
      this.queued = false;
      await this.options.onRead();
      if (owner === this.identity) await this.refresh();
    } catch (error) {
      if (owner === this.identity && !this.sessionEnded(error))
        this.markError = 'Couldn’t mark messages read. Try again.';
    } finally {
      if (owner === this.identity) {
        this.marking = false;
        this.render();
      }
    }
  }

  rowFor(id) {
    const row = button('', 'inbox-item', async (event) => {
      const current = this.items?.find((item) => item.id === id);
      if (!current) return;
      const owner = this.identity;
      this.openError = '';
      row.setAttribute('aria-busy', 'true');
      try {
        await this.options.onOpen(current, event);
      } catch {
        if (owner === this.identity && !this.container.hidden)
          this.openError = 'Couldn’t open this message. Try again.';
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

  renderToolbar(error) {
    const { filters, filter, count, marking, loading, identity, find } = this;
    for (const button of filters)
      button.setAttribute('aria-pressed', String(button.dataset.inboxFilter === filter));
    const total = find('.inbox-unread-total');
    total.hidden = !count;
    total.textContent = count > 99 ? '99+' : String(count);
    const mark = find('.inbox-mark');
    mark.disabled = !count || marking;
    mark.querySelector('.inbox-mark-label').textContent = marking ? 'Marking…' : 'Mark all read';
    const notice = error || (!this.items ? 'Loading your inbox…' : '');
    find('.inbox-status').textContent = notice;
    find('.inbox-status').hidden = !notice || !identity;
    find('.inbox-retry').hidden = !error || Boolean(loading) || marking;
  }

  renderFooter(error, shown) {
    const { cursor, filter, loading, items, find } = this;
    const capped = !!cursor && shown >= LIMIT;
    const empty = find('.inbox-empty');
    empty.hidden = !items || Boolean(loading) || Boolean(error) || shown > 0;
    empty.querySelector('h2').textContent = FILTERS[filter].title;
    empty.querySelector('p').textContent = FILTERS[filter].empty;
    const more = find('.inbox-more');
    more.hidden = !cursor || capped;
    more.disabled = Boolean(loading);
    more.textContent = loading ? 'Loading…' : 'Show earlier';
    const limit = find('.inbox-limit');
    limit.hidden = !capped;
    limit.textContent = FILTERS[filter].limit;
  }

  renderRows() {
    const { list, items, options } = this;
    const previous = new Map([...list.children].map((row) => [row.dataset.inboxMessage, row]));
    const days = new Map(
      [...list.querySelectorAll(':scope > .message-day-divider')].map((node) => [
        node.dataset.day,
        node,
      ]),
    );

    // Mark mentions without nesting a link inside a button. Members can load or
    // change names after the first page, even if the number of people is unchanged.
    const people = [...options.people()];
    const names = JSON.stringify(people.map(({ id, name }) => [id, name]));
    const members = { people, me: this.identity?.id };
    const view = { avatar: options.avatar, members, renamed: names !== this.memberNames };
    /** @type {Element[]} */
    const nodes = [];
    items?.forEach((item, index) => {
      const divider = dayDivider(item, items[index - 1], days.get(messageDay(item.created_at)));
      if (divider) nodes.push(divider);
      const row = previous.get(item.id) ?? this.rowFor(item.id);
      nodes.push(paintRow(row, item, view));
    });
    this.memberNames = names;
    reconcileChildren(list, nodes);
  }

  render() {
    const { list, container, items } = this;
    const focused = /** @type {Element} */ (document.activeElement),
      hadFocus = container.contains(focused);
    const error = this.openError || this.markError || this.loadError;
    this.renderToolbar(error);
    list.setAttribute('aria-busy', String(Boolean(this.loading)));
    this.renderRows();
    this.renderFooter(error, items?.length ?? 0);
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

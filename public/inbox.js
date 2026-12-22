// @ts-check
// Human Inbox: messages addressed to the signed-in human, with Unread/All filters, bounded
// paging, Mark all read and opening the exact message in chat. It reads like the transcript: one
// heading with the filters, rows under day dividers, and mentions marked in each preview.
import { getChatMotion } from './chat-motion.js';
import { button, reconcileChildren } from './dom.js';
import { shortDate } from './time.js';
import { dayDivider } from './chat-messages.js';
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
function paintRow(row, item, { avatar, mentions }) {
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
  mentions(row.querySelector('.inbox-preview'), item.preview);
  row.querySelector('.inbox-unread-dot').hidden = Boolean(item.read_at);
  return row;
}

// One feed for the selected filter. Its unread count also drives the Inbox badge.
export function createInbox({ container, api, avatar, people, onOpen, onCount, onRead, onMenu }) {
  /** @type {{ id: string } | null} The signed-in human; agents have no Inbox. */
  let identity = null;
  /** @type {Promise<boolean> | null} */
  let loading = null;
  /** @type {string | null} */
  let cursor = null;
  let visible = false,
    filter = 'unread',
    generation = 0,
    items = [],
    hasMore = false,
    loaded = false;
  let queued = false,
    count = 0,
    latest = '0',
    marking = false,
    loadError = '',
    markError = '',
    openError = '';
  container.innerHTML =
    '<header class="inbox-heading"><button id="inbox-open-nav" class="icon-button mobile-nav" type="button" aria-label="Open conversations" aria-controls="sidebar" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' +
    '<h1 id="inbox-title" tabindex="-1">Inbox</h1>' +
    '<div class="inbox-filters" role="group" aria-label="Inbox filter"><button type="button" data-inbox-filter="unread" aria-pressed="true">Unread <span class="inbox-unread-total" hidden></span></button>' +
    '<button type="button" data-inbox-filter="all" aria-pressed="false">All</button></div>' +
    '<button class="inbox-mark" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m2 12 5 5L17 7M12 16l1 1L23 7"/></svg><span class="inbox-mark-label">Mark all read</span></button></header>' +
    '<div class="inbox-scroll"><div class="inbox-feed"><p class="inbox-status" role="status" aria-live="polite" hidden></p>' +
    '<button class="inbox-retry" type="button" hidden>Try again</button><div class="inbox-list" aria-label="Messages sent to you"></div>' +
    '<div class="inbox-empty" hidden><span class="inbox-empty-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m7 12 3 3 7-7"/></svg></span>' +
    '<h2></h2><p></p></div><button class="inbox-more" type="button" hidden>Show earlier</button>' +
    '<p class="inbox-limit" hidden>Showing the latest 100 messages.</p></div></div>';
  // Previews mark mentions without links: the whole row already opens the message. A preview is
  // redrawn when its text or the known members change, as members may load after the Inbox.
  const mentions = (/** @type {HTMLElement} */ node, /** @type {string} */ text) => {
    const known = [...(people ? people() : [])],
      key = known.length + ':' + text;
    if (node.dataset.text === key) return;
    node.dataset.text = key;
    node.textContent = text;
    linkMentions(node, { people: known, me: identity?.id });
  };
  const find = (selector) => container.querySelector(selector),
    list = find('.inbox-list'),
    title = find('h1'),
    scroll = find('.inbox-scroll');
  const filters = [...container.querySelectorAll('[data-inbox-filter]')];
  find('#inbox-open-nav').addEventListener('click', onMenu);
  find('.inbox-mark').addEventListener('click', () => {
    void markAll();
  });
  find('.inbox-more').addEventListener('click', () => {
    void load({ more: true });
  });
  find('.inbox-retry').addEventListener('click', () => {
    openError = '';
    if (markError) void markAll();
    else void load();
  });
  for (const button of filters)
    button.addEventListener('click', () => {
      if (filter === button.dataset.inboxFilter) return;
      filter = button.dataset.inboxFilter;
      scroll.scrollTop = 0;
      clear();
      void load();
    });
  function clear() {
    generation++;
    items = [];
    cursor = null;
    hasMore = loaded = false;
    loading = null;
    queued = false;
    loadError = markError = openError = '';
    render();
  }
  function sessionEnded() {
    setIdentity(null);
    signedOut(
      Object.assign(new Error('Your sign-in changed. Reload Relay to continue.'), { status: 401 }),
    );
  }
  // The next older page, or the first page with as many rows as are already shown. A hidden
  // Inbox with a list already loaded needs only its unread count, which every page carries, so
  // it reads one row; the list shows until it opens and reloads.
  /** @param {boolean} more @param {string} principalId */
  function pageParams(more, principalId) {
    const size = more
      ? Math.min(20, LIMIT - items.length)
      : visible || !loaded
        ? Math.max(20, Math.min(LIMIT, items.length))
        : 1;
    const params = new URLSearchParams({ limit: String(size) });
    if (more) params.set('before', String(cursor));
    if (filter === 'unread') params.set('unread_only', 'true');
    params.set('expected_principal_id', principalId);
    return params;
  }
  // Older-page loads cannot extend the Mark all read snapshot, and a count-only read leaves the
  // list for the Inbox to load when it opens.
  /** @param {any} data @param {{ more: boolean, countOnly: boolean }} kind */
  function absorbPage(data, { more, countOnly }) {
    if (!more) {
      count = data.unread_count;
      latest = data.latest_seq;
      onCount(count);
    }
    if (countOnly) return;
    items = more ? appendPage(items, data.items).slice(0, LIMIT) : data.items;
    cursor = data.next_cursor;
    hasMore = data.has_more;
    loaded = true;
  }
  function load({ more = false } = {}) {
    if (!identity) return Promise.resolve(false);
    if (loading) {
      if (!more) queued = true;
      return loading;
    }
    if (more && (!hasMore || items.length >= LIMIT)) return Promise.resolve(true);
    const epoch = generation,
      params = pageParams(more, identity.id),
      countOnly = params.get('limit') === '1' && !more;
    loadError = '';
    loading = (async () => {
      try {
        const data = await api('/browser/notifications?' + params);
        if (epoch !== generation) return false;
        absorbPage(data, { more, countOnly });
        return true;
      } catch (error) {
        if (epoch !== generation) return false;
        if (error.status === 401 || error.status === 409) {
          sessionEnded();
          return false;
        }
        loadError = 'Couldn’t refresh your inbox.';
        return false;
      } finally {
        if (epoch === generation) {
          loading = null;
          render();
          if (queued) {
            queued = false;
            void load();
          }
        }
      }
    })();
    render();
    return loading;
  }
  async function markAll() {
    if (!identity || marking || !count) return;
    let epoch = generation;
    marking = true;
    markError = '';
    render();
    try {
      await api('/browser/notifications/read', {
        method: 'POST',
        data: { through_seq: latest, expected_principal_id: identity.id },
      });
      if (epoch !== generation) return;
      // Responses requested before the write must not restore stale unread rows.
      epoch = ++generation;
      loading = null;
      queued = false;
      marking = false;
      await onRead();
      await load();
    } catch (error) {
      if (epoch !== generation) return;
      if (error.status === 401 || error.status === 409) {
        sessionEnded();
        return;
      }
      markError = 'Couldn’t mark messages read. Try again.';
    } finally {
      if (epoch === generation) {
        marking = false;
        render();
      }
    }
  }
  function rowFor(item) {
    const row = button('', 'inbox-item', (event) => {
      const current = items.find((value) => value.id === item.id);
      if (!current) return;
      // A later choice wins: chat navigation discards the results of earlier ones.
      const owner = identity;
      openError = '';
      row.setAttribute('aria-busy', 'true');
      void Promise.resolve(onOpen(current, event))
        .catch(() => {
          if (owner === identity && visible) openError = 'Couldn’t open this message. Try again.';
        })
        .finally(() => {
          row.removeAttribute('aria-busy');
          if (owner === identity) render();
        });
    });
    row.dataset.inboxMessage = item.id;
    row.innerHTML =
      '<span class="inbox-avatar" aria-hidden="true"></span><span class="inbox-copy"><span class="inbox-item-heading"><strong></strong><span class="inbox-context"></span><time></time><span class="inbox-unread-dot" aria-hidden="true"></span></span><span class="inbox-preview"></span></span>';
    return row;
  }
  // The filters, unread total, Mark all read and the status line with its Retry.
  /** @param {string} error */
  function renderToolbar(error) {
    for (const button of filters)
      button.setAttribute('aria-pressed', String(button.dataset.inboxFilter === filter));
    const total = find('.inbox-unread-total');
    total.hidden = !count;
    total.textContent = count > 99 ? '99+' : String(count);
    const mark = find('.inbox-mark');
    mark.disabled = !count || marking;
    mark.querySelector('.inbox-mark-label').textContent = marking ? 'Marking…' : 'Mark all read';
    const notice = error || (!loaded ? 'Loading your inbox…' : '');
    find('.inbox-status').textContent = notice;
    find('.inbox-status').hidden = !notice || !identity;
    find('.inbox-retry').hidden = !error || Boolean(loading) || marking;
  }
  // The empty state, Show earlier and the note that only the latest LIMIT are shown.
  /** @param {string} error @param {number} shown */
  function renderFooter(error, shown) {
    const capped = hasMore && items.length >= LIMIT;
    const empty = find('.inbox-empty');
    empty.hidden = !identity || !loaded || Boolean(loading) || Boolean(error) || shown > 0;
    empty.querySelector('h2').textContent = FILTERS[filter].title;
    empty.querySelector('p').textContent = FILTERS[filter].empty;
    const more = find('.inbox-more');
    more.hidden = !hasMore || capped;
    more.disabled = Boolean(loading);
    more.textContent = loading ? 'Loading…' : 'Show earlier';
    const limit = find('.inbox-limit');
    limit.hidden = !capped;
    limit.textContent = FILTERS[filter].limit;
  }
  function render() {
    // hadFocus is false when nothing has focus.
    const focused = /** @type {Element} */ (document.activeElement),
      hadFocus = container.contains(focused);
    const selected = focused?.closest('[data-inbox-message]')?.getAttribute('data-inbox-message');
    const error = openError || markError || loadError;
    renderToolbar(error);
    list.setAttribute('aria-busy', String(Boolean(loading)));
    const previous = new Map([...list.children].map((row) => [row.dataset.inboxMessage, row]));
    const days = new Map(
      [...list.querySelectorAll(':scope > .message-day-divider')].map((node) => [
        node.dataset.day,
        node,
      ]),
    );
    /** @type {Element[]} */
    const nodes = [];
    let shown = 0;
    if (identity)
      items.forEach((item, index) => {
        // Newest first, so a day's divider goes above its first (newest) row.
        const divider = dayDivider(
          { created_at: item.created_at },
          index ? { created_at: items[index - 1].created_at } : null,
        );
        if (divider) {
          // Keep a day's divider, relabelled, so a refresh does not replace it.
          const kept = days.get(divider.dataset.day);
          nodes.push((kept && dayDivider({ created_at: item.created_at }, null, kept)) || divider);
        }
        nodes.push(paintRow(previous.get(item.id) || rowFor(item), item, { avatar, mentions }));
        shown++;
      });
    // Reuse rows, so background updates do not detach a focused message.
    reconcileChildren(list, nodes);
    renderFooter(error, shown);
    restoreFocus(focused, hadFocus, selected);
  }
  // Keeps focus on the row that had it, or moves it to the heading when the focused control
  // went away, was disabled or was hidden.
  /** @param {Element} focused @param {boolean} hadFocus @param {string | null | undefined} selected */
  function restoreFocus(focused, hadFocus, selected) {
    if (selected)
      list
        .querySelector(`[data-inbox-message="${CSS.escape(selected)}"]`)
        ?.focus({ preventScroll: true });
    if (
      visible &&
      hadFocus &&
      (!focused.isConnected || focused.matches(':disabled') || !focused.getClientRects().length)
    )
      title.focus({ preventScroll: true });
  }
  function setIdentity(principal) {
    const next = principal && principal.kind !== 'agent' ? principal : null;
    if (next?.id === identity?.id) return;
    identity = next;
    filter = 'unread';
    count = 0;
    latest = '0';
    marking = false;
    scroll.scrollTop = 0;
    onCount(0);
    clear();
  }
  function setVisible(value) {
    const changed = visible !== value;
    visible = value;
    container.hidden = !visible;
    if (!visible) {
      openError = '';
      return;
    }
    void load();
    if (changed) {
      getChatMotion(container.ownerDocument).open(container);
      title.focus({ preventScroll: true });
    }
  }
  return { setIdentity, setVisible, refresh: () => load() };
}

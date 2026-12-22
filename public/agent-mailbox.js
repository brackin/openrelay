// @ts-check
// Settings agent mailbox view: paged list of an agent's messages with detail pane and back
// navigation.
import { el, button } from './dom.js';
import { appendPage } from './paged-feed.js';
import { unauthorized } from './api-client.js';
import { keepFocus, tree, say } from './settings-content.js';

/** @param {any} message */
const mailboxContent = (message) =>
  typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2);
/** Text written by a person or agent. @param {keyof HTMLElementTagNameMap} tag @param {string} className @param {string} text */
const user = (tag, className, text) => el(tag, className, text, { 'data-user-content': '' });
/** @param {string} value */
const date = (value) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const badge = (m) =>
  el(
    'span',
    `mailbox-badge ${m.acked_at ? 'is-acked' : 'is-pending'}`,
    m.acked_at ? 'Acknowledged' : 'Pending',
  );
const conversation = (m) => (m.thread_kind === 'direct' ? 'Direct conversation' : m.thread_title);
/** Delivery status tabs: [status, label, totals field]. @type {[string, string, string][]} */
const statusTabs = [
  ['pending', 'Pending', 'pending'],
  ['acked', 'Acknowledged', 'acked'],
  ['all', 'All messages', 'total'],
];
const emptyStates = {
  failed: ['Messages unavailable', 'Try refreshing the mailbox.'],
  search: ['No matching messages', 'Try another name or a few words from the message.'],
  pending: [
    'All caught up',
    'There are no deliveries waiting for this Agent. Browse acknowledged messages to see past activity.',
  ],
  other: ['No messages yet', 'Delivered messages will appear here.'],
};
const readerPlaceholder = () =>
  tree(
    el('div', 'mailbox-reader-placeholder'),
    el('div', 'mailbox-empty-icon', '↙', { 'aria-hidden': 'true' }),
    el('h3', '', 'Every delivery, in one place'),
    el('p', '', 'Choose a message to read its content and delivery details.'),
  );
/** @param {any} m */
const preview = (m) => {
  const text = mailboxContent(m);
  return text.length > 240 ? text.slice(0, 240) + '…' : text;
};
/** Who received a message, when, and whether it was acknowledged. @param {any} m @param {string} recipient */
function deliveryDetails(m, recipient) {
  const rows = [
    ['Delivered to', recipient],
    ['Received', new Date(m.created_at).toLocaleString()],
    [
      'Acknowledgment',
      m.acked_at ? new Date(m.acked_at).toLocaleString() : 'Awaiting Agent processing',
    ],
  ];
  return tree(
    el('dl', 'mailbox-metadata'),
    ...rows.map(([label, value]) => tree(el('div'), el('dt', '', label), user('dd', '', value))),
  );
}

/**
 * @param {{ root: HTMLElement, api: import('./api-client.js').Api, avatar: (person: any) => HTMLElement,
 *   openConversation: (agent: any) => Promise<void>, onBack: () => void }} options
 */
export function createAgentMailbox({ root, api, avatar, openConversation, onBack }) {
  /** @type {any} */ let agent = null;
  /** @type {any[]} */ let items = [];
  /** @type {Record<string, number>} */ let totals = {};
  /** @type {string | null} */ let selected = null;
  /** @type {string | null} */ let cursor = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let searchTimer;
  let status = 'pending',
    more = false,
    loading = false,
    failed = false,
    generation = 0;
  const title = user('h2', '', ''),
    identity = tree(
      el('div', 'mailbox-identity'),
      tree(el('div'), el('span', 'mailbox-eyebrow', 'Agent mailbox'), title),
    );
  const refresh = button('Refresh', 'secondary', () => void load()),
    tabs = el('div', 'mailbox-tabs', undefined, { role: 'group', 'aria-label': 'Delivery status' });
  const search = el('input', '', undefined, {
    type: 'search',
    maxlength: '200',
    placeholder: 'Search messages, people or conversations',
    'aria-label': 'Search messages, people or conversations',
  });
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    generation++;
    loading = false;
    items = [];
    more = false;
    clearSelection();
    searchTimer = setTimeout(() => void load(), 250);
  });
  const notice = el('p', 'mailbox-notice', undefined, { role: 'status' }),
    resultCount = el('span'),
    list = el('div', 'mailbox-messages'),
    empty = el('div', 'mailbox-empty', undefined, { role: 'status' });
  const loadMore = button('Load older messages', 'secondary mailbox-more', () => void load(true)),
    reader = el('section', 'mailbox-reader', undefined, { 'aria-label': 'Message details' });
  const listPane = tree(
    el('section', 'mailbox-list-pane', undefined, { 'aria-label': 'Delivered messages' }),
    tree(el('div', 'mailbox-list-heading'), el('span', '', 'Newest first'), resultCount),
    list,
    empty,
    loadMore,
  );
  const workspace = tree(el('div', 'mailbox-workspace'), listPane, reader);
  notice.hidden = true;
  root.append(
    button('All Agents', 'mailbox-back text-button', () => {
      reset();
      onBack();
    }),
    tree(el('header', 'mailbox-header'), identity, refresh),
    el(
      'p',
      'mailbox-caption',
      'A read-only view of messages delivered to this Agent. Opening a message does not acknowledge it.',
    ),
    tree(el('div', 'mailbox-toolbar'), tabs, search),
    notice,
    workspace,
  );
  function clearSelection() {
    selected = null;
    workspace.classList.remove('is-reading');
  }
  function renderReader() {
    const m = items.find((item) => item.id === selected);
    if (!m) {
      reader.replaceChildren(readerPlaceholder());
      return;
    }
    const back = button('Back to messages', 'text-button mailbox-reader-back', () => {
      clearSelection();
      render();
      /** @type {HTMLElement | null} */ (
        list.querySelector(`[data-mailbox-message="${m.id}"]`)
      )?.focus();
    });
    const open = button(
      'Open conversation',
      'primary',
      () =>
        void openConversation({
          ...agent,
          oldest_pending: { id: m.id, thread_id: m.thread_id, topic_root_id: m.topic_root_id },
        }).catch(() => say(notice, 'Could not open this conversation. Try again.')),
    );
    reader.replaceChildren(
      tree(el('div', 'mailbox-reader-top'), back, badge(m)),
      tree(
        el('div', 'mailbox-author'),
        avatar({ id: m.sender_id, name: m.sender_name, avatar: m.sender_avatar }),
        user('h3', '', m.sender_name),
      ),
      tree(
        el('div', 'mailbox-context'),
        user('span', '', conversation(m)),
        el('time', '', date(m.created_at)),
      ),
      user(
        'div',
        'mailbox-body' + (m.type === 'json' || typeof m.content !== 'string' ? ' is-json' : ''),
        mailboxContent(m),
      ),
      deliveryDetails(m, agent.name),
      tree(el('footer', 'mailbox-reader-footer'), open),
    );
  }
  /** @param {string} key */
  function showStatus(key) {
    if (status === key) return;
    status = key;
    items = [];
    more = false;
    clearSelection();
    void load();
  }
  function renderTabs() {
    keepFocus(tabs, 'data-mailbox-status', () =>
      tabs.replaceChildren(
        ...statusTabs.map(([key, label, field]) =>
          tree(
            button('', 'mailbox-tab', () => showStatus(key), {
              'data-mailbox-status': key,
              'aria-pressed': String(status === key),
            }),
            el('span', '', label),
            el(
              'span',
              'mailbox-tab-count',
              totals[field] === undefined ? '—' : String(totals[field]),
            ),
          ),
        ),
      ),
    );
  }
  /** @param {any} m */
  function messageButton(m) {
    return tree(
      button(
        '',
        'mailbox-message' + (selected === m.id ? ' selected' : ''),
        () => {
          selected = m.id;
          workspace.classList.add('is-reading');
          render();
          reader.querySelector('button')?.focus();
        },
        { 'data-mailbox-message': m.id, 'aria-pressed': String(selected === m.id) },
      ),
      tree(
        el('span', 'mailbox-message-top'),
        user('strong', '', m.sender_name),
        el('time', '', date(m.created_at)),
      ),
      user('span', 'mailbox-preview', preview(m)),
      tree(el('span', 'mailbox-message-bottom'), user('span', '', conversation(m)), badge(m)),
    );
  }
  // Loading never coincides with a failure: each load clears it.
  function emptyState() {
    if (failed) return emptyStates.failed;
    if (search.value) return emptyStates.search;
    return status === 'pending' ? emptyStates.pending : emptyStates.other;
  }
  function renderEmpty() {
    empty.hidden = items.length > 0;
    empty.replaceChildren();
    if (items.length) return;
    const [heading, body] = emptyState();
    empty.append(
      el('div', 'mailbox-empty-icon', loading ? '···' : '✓', { 'aria-hidden': 'true' }),
      el('h3', '', loading ? 'Loading messages…' : heading),
      el('p', '', body),
    );
  }
  function render() {
    title.textContent = agent?.name ?? '';
    refresh.disabled = loadMore.disabled = loading;
    identity.querySelector('.avatar')?.remove();
    if (agent) identity.prepend(avatar(agent));
    renderTabs();
    keepFocus(list, 'data-mailbox-message', () =>
      list.replaceChildren(...items.map(messageButton)),
    );
    listPane.setAttribute('aria-busy', String(loading));
    resultCount.textContent = items.length ? `${items.length} loaded` : '';
    renderEmpty();
    loadMore.hidden = !more;
    loadMore.textContent = loading ? 'Loading messages…' : 'Load older messages';
    renderReader();
  }
  /** The next page, or the first, of this status and search. @param {string} id @param {boolean} append */
  function mailboxPath(id, append) {
    const params = new URLSearchParams({ status, limit: '30' }),
      query = search.value.trim();
    if (append && cursor) params.set('before', cursor);
    if (query) params.set('q', query);
    return `/agents/${encodeURIComponent(id)}/mailbox?${params}`;
  }
  async function load(append = false) {
    if (!agent || (append && loading)) return;
    clearTimeout(searchTimer);
    const request = ++generation,
      id = agent.id;
    loading = true;
    failed = false;
    notice.hidden = true;
    render();
    try {
      const result = await api(mailboxPath(id, append));
      if (request !== generation) return;
      agent = result.agent;
      totals = result.totals;
      items = append ? appendPage(items, result.items) : result.items;
      cursor = result.next_cursor;
      more = result.has_more;
    } catch (error) {
      if (request !== generation) return;
      failed = true;
      say(notice, 'Mailbox could not be refreshed. Try again.');
      unauthorized(error);
    } finally {
      if (request === generation) {
        loading = false;
        render();
      }
    }
  }
  function reset() {
    generation++;
    clearTimeout(searchTimer);
    agent = null;
    items = [];
    totals = {};
    cursor = null;
    more = false;
    failed = false;
    loading = false;
    clearSelection();
    root.hidden = true;
  }
  return {
    open(p) {
      reset();
      agent = p;
      status = 'pending';
      search.value = '';
      root.hidden = false;
      void load();
    },
    reset,
  };
}

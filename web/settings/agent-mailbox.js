// @ts-check
// Settings agent mailbox view: paged list of an agent's messages with detail pane and back
// navigation.
import { $, el, button } from '../shared/dom.js';
import { appendPage } from '../chat/paged-feed.js';
import { unauthorized } from '../shared/api-client.js';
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

export class AgentMailbox {
  /** @type {any} */ agent = null;
  /** @type {any[]} */ items = [];
  /** @type {Record<string, number>} */ totals = {};
  /** @type {string | null} */ selected = null;
  /** @type {string | null} */ cursor = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ searchTimer;

  status = 'pending';
  /** @type {Promise<any> | null} */
  request = null;
  failed = false;
  root = $('.agent-mailbox');
  search = $('input#mailbox-search');
  reader = $('.mailbox-reader');
  list = $('.mailbox-messages');
  notice = $('.mailbox-notice');

  /**
   * @param {{ api: import('../shared/api-client.js').Api, avatar: (person: any) => HTMLElement,
   *   openConversation: (agent: any) => Promise<void>, onBack: () => void }} options
   */
  constructor(options) {
    this.options = options;
    $('.mailbox-back').addEventListener('click', () => {
      this.reset();
      options.onBack();
    });
    $('#mailbox-refresh').addEventListener('click', () => void this.load());
    $('.mailbox-more').addEventListener('click', () => void this.load(true));
    this.search.addEventListener('input', () => {
      this.clearResults();
      this.notice.hidden = true;
      this.render(true);
      this.searchTimer = setTimeout(() => void this.load(), 250);
    });
  }
  open(agent) {
    this.reset();
    this.agent = agent;
    this.root.hidden = false;
    void this.load();
    $('.mailbox-back').focus();
  }
  reset() {
    this.clearResults();
    this.agent = null;
    this.totals = {};
    this.status = 'pending';
    this.search.value = '';
    this.root.hidden = true;
    $('.mailbox-identity h2').textContent = '';
    $('.mailbox-identity .avatar')?.remove();
    this.reader.replaceChildren();
    this.list.replaceChildren();
  }
  clearResults() {
    clearTimeout(this.searchTimer);
    this.items = [];
    this.cursor = null;
    this.request = null;
    this.selected = null;
    $('.mailbox-workspace').classList.remove('is-reading');
  }

  renderReader() {
    const { reader, list, agent, notice } = this;
    const { avatar, openConversation } = this.options;
    const m = this.items.find((item) => item.id === this.selected);
    if (!m) {
      reader.replaceChildren(readerPlaceholder());
      return;
    }
    const back = button('Back to messages', 'text-button mailbox-reader-back', () => {
      this.selected = null;
      this.render();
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

  renderTabs() {
    const tabs = $('.mailbox-tabs');
    keepFocus(tabs, 'data-mailbox-status', () =>
      tabs.replaceChildren(
        ...statusTabs.map(([key, label, field]) =>
          tree(
            button(
              '',
              'mailbox-tab',
              () => {
                if (this.status === key) return;
                this.clearResults();
                this.status = key;
                void this.load();
              },
              {
                'data-mailbox-status': key,
                'aria-pressed': String(this.status === key),
              },
            ),
            el('span', '', label),
            el('span', 'mailbox-tab-count', String(this.totals[field] ?? '—')),
          ),
        ),
      ),
    );
  }
  /** @param {any} m */
  messageButton(m) {
    return tree(
      button(
        '',
        'mailbox-message' + (this.selected === m.id ? ' selected' : ''),
        () => {
          this.selected = m.id;
          this.render();
          this.reader.querySelector('button')?.focus();
        },
        { 'data-mailbox-message': m.id, 'aria-pressed': String(this.selected === m.id) },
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

  emptyState() {
    if (this.failed) return emptyStates.failed;
    if (this.search.value) return emptyStates.search;
    return this.status === 'pending' ? emptyStates.pending : emptyStates.other;
  }

  render(loading = !!this.request) {
    const { agent, items, list } = this;
    const identity = $('.mailbox-identity');
    $('.mailbox-identity h2').textContent = agent.name;
    identity.querySelector('.avatar')?.remove();
    identity.prepend(this.options.avatar(agent));
    this.renderTabs();
    keepFocus(list, 'data-mailbox-message', () =>
      list.replaceChildren(...items.map((item) => this.messageButton(item))),
    );
    $('.mailbox-list-pane').setAttribute('aria-busy', String(loading));
    $('#mailbox-count').textContent = items.length ? `${items.length} loaded` : '';
    const loadMore = /** @type {HTMLButtonElement} */ ($('.mailbox-more'));
    loadMore.hidden = !this.cursor;
    $('button#mailbox-refresh').disabled = loadMore.disabled = loading;
    loadMore.textContent = loading ? 'Loading messages…' : 'Load older messages';
    $('.mailbox-workspace').classList.toggle('is-reading', !!this.selected);
    this.renderReader();
    const empty = $('.mailbox-empty');
    empty.hidden = items.length > 0;
    empty.replaceChildren();
    if (items.length) return;
    const [heading, body] = this.emptyState();
    empty.append(
      el('div', 'mailbox-empty-icon', loading ? '···' : '✓', { 'aria-hidden': 'true' }),
      el('h3', '', loading ? 'Loading messages…' : heading),
      el('p', '', loading ? '' : body),
    );
  }

  applyPage(result, append) {
    this.agent = result.agent;
    this.totals = result.totals;
    this.items = append ? appendPage(this.items, result.items) : result.items;
    this.cursor = result.has_more ? result.next_cursor : null;
    if (!this.items.some((item) => item.id === this.selected)) this.selected = null;
  }
  path(append) {
    const params = new URLSearchParams({ status: this.status, limit: '30' });
    if (append && this.cursor) params.set('before', this.cursor);
    const query = this.search.value.trim();
    if (query) params.set('q', query);
    return `/agents/${encodeURIComponent(this.agent.id)}/mailbox?${params}`;
  }
  async load(append = false) {
    if (!this.agent || (append && (!this.cursor || this.request))) return;
    clearTimeout(this.searchTimer);
    const request = this.options.api(this.path(append));
    this.request = request;
    this.failed = false;
    this.notice.hidden = true;
    this.render();
    try {
      const result = await request;
      if (request !== this.request) return;
      this.applyPage(result, append);
    } catch (error) {
      if (request !== this.request) return;
      this.failed = true;
      say(this.notice, 'Mailbox could not be refreshed. Try again.');
      unauthorized(error);
    } finally {
      if (request === this.request) {
        this.request = null;
        this.render();
      }
    }
  }
}

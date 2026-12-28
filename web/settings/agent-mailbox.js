// @ts-check
// An agent's read-only mailbox. Selecting a message updates only the reader and the
// two selection states. Paging keeps the reader and earlier rows mounted.
import { $, $$, el, button, setText } from '../shared/dom.js';
import { appendPage } from '../shared/pages.js';
import { isRecord, unauthorized } from '../shared/api-client.js';
import { conversationLink } from './receiving-status.js';
import { dateText } from './settings-session.js';
import { keepFocus, tree, say } from './settings-content.js';

/** @import { AgentMailboxPage } from '../types.js' */
/** @typedef {AgentMailboxPage['agent']} MailboxAgent */
/** @typedef {AgentMailboxPage['items'][number]} MailboxMessage */
// Describe the event that was delivered. A task may have changed since then.
const taskEvents = new Map([
  ['created', 'Shared a task'],
  ['assigned', 'Requested a task'],
  ['available', 'Offered a task'],
  ['blocked', 'Reported a blocked task'],
  ['completed', 'Completed a task'],
]);
/** @param {Record<string,unknown>} value */
function caption(value) {
  for (const field of ['title', 'caption', 'text', 'body', 'name']) {
    const text = value[field];
    if (typeof text === 'string' && text.trim()) return text;
  }
  return '';
}
/** @param {MailboxMessage} message */
function mailboxContent({ type, content }) {
  if (typeof content === 'string') return content;
  const object = isRecord(content) ? content : {};
  if (type === 'json' && object.kind === 'task' && typeof object.task_id === 'string') {
    const event = typeof object.event === 'string' ? object.event : '';
    return taskEvents.get(event) ?? 'Shared a task';
  }
  return caption(object) || (type === 'artifact' ? 'Shared an attachment' : 'Shared data');
}
/** @param {MailboxMessage} m */
const badge = (m) =>
  el(
    'span',
    `mailbox-badge ${m.acked_at ? 'is-acked' : 'is-pending'}`,
    m.acked_at ? 'Acknowledged' : 'Pending',
  );
/** @param {MailboxMessage} m */
const conversation = (m) => (m.thread_kind === 'direct' ? 'Direct conversation' : m.thread_title);
const emptyStates = {
  failed: ['Messages unavailable', 'Try refreshing the mailbox.'],
  search: ['No matching messages', 'Try another name or a few words from the message.'],
  pending: ['Nothing waiting', 'Choose All to see earlier deliveries.'],
  other: ['No messages yet', 'Delivered messages will appear here.'],
};
/** @param {MailboxMessage} m */
const preview = (m) => {
  const text = mailboxContent(m);
  return text.length > 240 ? text.slice(0, 240) + '…' : text;
};
export class AgentMailbox {
  /** @type {MailboxAgent|null} */ agent = null;
  /** @type {MailboxMessage[]} */ items = [];
  /** @type {Record<string, number>} */ totals = {};
  /** @type {string | null} */ selected = null;
  /** @type {string | null} */ cursor = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ searchTimer;

  status = 'pending';
  fromDetails = false;
  /** @type {Promise<AgentMailboxPage> | null} */
  request = null;
  failed = false;
  root = $('.agent-mailbox');
  search = $('input#mailbox-search');
  reader = $('.mailbox-reader');
  list = $('.mailbox-messages');
  notice = $('.mailbox-notice');
  tabs = $$('button[data-mailbox-status]');

  /**
   * @param {{ api: import('../shared/api-client.js').Api, avatar: (person: Pick<MailboxAgent,'id'|'name'|'avatar'>) => HTMLElement,
   *   onBack: (id:string, fromDetails:boolean) => void }} options
   */
  constructor(options) {
    this.options = options;
    for (const tab of this.tabs) {
      tab.addEventListener('click', () => {
        const status = tab.dataset.mailboxStatus;
        if (!status || this.status === status) return;
        this.clearResults();
        this.status = status;
        void this.load();
      });
    }
    $('.mailbox-back').addEventListener('click', () => {
      const id = this.agent?.id;
      this.reset();
      if (id) options.onBack(id, this.fromDetails);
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
  /** @param {MailboxAgent} agent */
  open(agent, fromDetails = false) {
    this.reset();
    this.agent = agent;
    this.fromDetails = fromDetails;
    $('.mailbox-back').textContent = fromDetails ? 'Agent details' : 'All agents';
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
  }
  clearResults() {
    clearTimeout(this.searchTimer);
    this.items = [];
    this.cursor = null;
    this.request = null;
    this.list.replaceChildren();
    this.showMessage();
  }

  /** @param {MailboxMessage} [m] */
  showMessage(m) {
    const { reader, list, agent } = this;
    const { avatar } = this.options;
    this.selected = m?.id ?? null;
    $('.mailbox-workspace').classList.toggle('is-reading', !!m);
    list.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    const template = $(m ? 'template#mailbox-message' : 'template#mailbox-placeholder');
    reader.replaceChildren(document.importNode(template.content, true));
    if (!m || !agent) return;
    const row = $(`button[data-mailbox-message="${CSS.escape(m.id)}"]`, list);
    row.setAttribute('aria-pressed', 'true');
    $('.mailbox-reader-top', reader).append(badge(m));
    $('.mailbox-author', reader).prepend(
      avatar({ id: m.sender_id, name: m.sender_name, avatar: m.sender_avatar }),
    );
    $('h3', reader).textContent = m.sender_name;
    $('.mailbox-context span', reader).textContent = conversation(m);
    $('time', reader).textContent = dateText(m.created_at);
    $('.mailbox-body', reader).textContent = mailboxContent(m);
    if (typeof m.content !== 'string') {
      $('.mailbox-original', reader).hidden = false;
      $('.mailbox-original pre', reader).textContent = JSON.stringify(m.content, null, 2);
    }
    $('[data-recipient]', reader).textContent = agent.name;
    $('[data-received]', reader).textContent = new Date(m.created_at).toLocaleString();
    $('[data-acknowledged]', reader).textContent = m.acked_at
      ? new Date(m.acked_at).toLocaleString()
      : 'Waiting';
    $('.mailbox-reader-back', reader).addEventListener('click', () => {
      this.showMessage();
      row.focus();
    });
    $('a.primary', reader).href = conversationLink(m);
  }

  /** @param {MailboxMessage} m */
  messageButton(m) {
    return tree(
      button(
        '',
        {
          class: 'mailbox-message',
          'data-mailbox-message': m.id,
          'aria-pressed': 'false',
        },
        () => {
          this.showMessage(m);
          this.reader.querySelector('button')?.focus();
        },
      ),
      tree(
        el('span', 'mailbox-message-top'),
        el('strong', '', m.sender_name),
        el('time', '', dateText(m.created_at)),
      ),
      el('span', 'mailbox-preview', preview(m)),
      tree(
        el('span', 'mailbox-message-bottom'),
        el('span', '', conversation(m)),
        ...(this.status === 'all' ? [badge(m)] : []),
      ),
    );
  }

  emptyState() {
    if (this.failed) return emptyStates.failed;
    if (this.search.value) return emptyStates.search;
    return this.status === 'pending' ? emptyStates.pending : emptyStates.other;
  }

  renderTabs() {
    for (const tab of this.tabs) {
      const key = tab.dataset.mailboxStatus ?? '';
      tab.setAttribute('aria-pressed', String(this.status === key));
      const count = key === 'all' ? this.totals.total : this.totals[key];
      $('.mailbox-tab-count', tab).textContent = String(count ?? '—');
    }
  }

  render(loading = !!this.request) {
    const { agent, items } = this;
    if (!agent) return;
    const identity = $('.mailbox-identity');
    $('.mailbox-identity h2').textContent = agent.name;
    identity.querySelector('.avatar')?.remove();
    identity.prepend(this.options.avatar(agent));
    this.renderTabs();
    $('.mailbox-list-pane').setAttribute('aria-busy', String(loading));
    $('#mailbox-count').textContent = items.length ? `${items.length} loaded` : '';
    const loadMore = $('button.mailbox-more');
    loadMore.hidden = !this.cursor;
    $('button#mailbox-refresh').disabled = loadMore.disabled = loading;
    loadMore.textContent = loading ? 'Loading messages…' : 'Load older messages';
    const empty = $('.mailbox-empty');
    empty.hidden = items.length > 0;
    empty.replaceChildren();
    if (items.length) return;
    const [heading, body] = this.emptyState();
    empty.append(
      el('div', { class: 'mailbox-empty-icon', 'aria-hidden': 'true' }, loading ? '···' : '✓'),
      el('h3', '', loading ? 'Loading messages…' : heading),
      el('p', '', loading ? '' : body),
    );
  }

  /** @param {AgentMailboxPage} result @param {boolean} append */
  applyPage(result, append) {
    const { list, items } = this;
    this.agent = result.agent;
    this.totals = result.totals;
    this.cursor = result.has_more ? result.next_cursor : null;
    if (append) {
      this.items = appendPage(items, result.items);
      list.append(...this.items.slice(items.length).map((item) => this.messageButton(item)));
      if (this.selected) setText($('[data-recipient]', this.reader), result.agent.name);
      return;
    }
    this.items = result.items;
    keepFocus(list, 'data-mailbox-message', () =>
      list.replaceChildren(...this.items.map((item) => this.messageButton(item))),
    );
    this.showMessage(this.items.find((item) => item.id === this.selected));
  }
  /** @param {string} id @param {boolean} append */
  path(id, append) {
    const params = new URLSearchParams({ status: this.status, limit: '30' });
    if (append && this.cursor) params.set('before', this.cursor);
    const query = this.search.value.trim();
    if (query) params.set('q', query);
    return `/agents/${encodeURIComponent(id)}/mailbox?${params}`;
  }
  async load(append = false) {
    if (!this.agent || (append && (!this.cursor || this.request))) return;
    clearTimeout(this.searchTimer);
    const request = this.options.api(this.path(this.agent.id, append));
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

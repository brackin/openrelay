// @ts-check
// Settings receiving status: the connection diagnostics page and its wake-up labels.
import { PollingScheduler } from '../shared/polling-scheduler.js';
import { AgentMailbox } from './agent-mailbox.js';
import { agentWake } from './wake-status.js';
import { $, el, button } from '../shared/dom.js';
import { signedOut } from '../shared/api-client.js';
import { keepFocus, tree } from './settings-content.js';

/**
 * One agent's observations from GET /agents/receiving.
 * @typedef {{ id: string, name: string, active: number, avatar?: string | null, pending_count: number,
 *   last_checked_at?: string | null, last_ack_at?: string | null,
 *   oldest_pending?: { id: string, thread_id: string, topic_root_id?: string | null, created_at: string } | null,
 *   native_wake?: any, event_wake?: any, wake_webhook?: { state: string } | null }} ReceivingAgent
 */
/**
 * How diagnostics word each overall wake state, with its tone class.
 * @type {Record<import('./wake-status.js').WakeState, [string, string]>}
 */
const overall = {
  unknown: ['Status unavailable', 'unknown'],
  attention: ['Needs attention', 'stale'],
  connected: ['Connected', 'connected'],
  waiting: ['Messages wait for the next check', ''],
};
/**
 * An agent's wake-up connections, the overall label and its tone class, from agentWake: the same
 * source as the Settings card.
 * @param {ReceivingAgent} agent
 * @returns {{ label: string, tone: string, configured: boolean, uncertain: boolean, attention?: boolean,
 *   details: import('./wake-status.js').WakeConnection[] }}
 */
export function receivingConnections(agent) {
  if (!agent.active)
    return { label: 'Disabled', tone: '', configured: false, uncertain: false, details: [] };
  const { state, connections: details } = agentWake(agent);
  const [label, tone] = overall[state];
  return {
    label,
    tone,
    configured: details.some((value) => value.configured),
    uncertain: details.some((value) => value.uncertain),
    attention: details.some((value) => value.attention),
    details,
  };
}
/** @type {[number, string, number][]} */
const units = [
  [1, 'seconds', 60],
  [60, 'minutes', 3600],
  [3600, 'hours', 86400],
];
/**
 * How long before an observation a time was. Anchored to the server clock, not an owner's
 * potentially skewed device clock.
 * @param {string} observedAt @param {string | null | undefined} value
 */
function relative(observedAt, value) {
  if (!value) return 'Not recorded';
  const seconds = Math.max(0, Math.floor((Date.parse(observedAt) - Date.parse(value)) / 1000));
  const [size, unit] = units.find(([, , limit]) => seconds < limit) ?? [86400, 'days'];
  return `${Math.floor(seconds / size)} ${unit} ago`;
}
/** The Notifications cell: the overall label and each configured or uncertain connection. @param {ReceivingAgent} p */
function notificationsCell(p) {
  const connections = receivingConnections(p);
  return tree(
    el('td'),
    el('span', `receiving-transport ${connections.tone}`, connections.label),
    ...connections.details
      .filter((value) => value.configured || value.uncertain)
      .map((value) => el('small', '', `${value.label}: ${value.text}`)),
  );
}
/** @type {Record<string, [string, (agent: ReceivingAgent) => boolean]>} */
const filters = {
  all: ['All Agents', () => true],
  attention: ['Needs attention', (p) => Boolean(p.active && p.pending_count > 0)],
  disabled: ['Disabled', (p) => !p.active],
};
/** @param {any} value @param {object} patch */
const mark = (value, patch) => (value ? { ...value, ...patch } : null);
/** While the status is stale, live observations of an enabled agent are unknown. @param {ReceivingAgent} p @returns {ReceivingAgent} */
const unknownNow = (p) => ({
  ...p,
  native_wake: mark(p.native_wake, { load_error: true }),
  event_wake: mark(p.event_wake, { load_error: true }),
  wake_webhook: mark(p.wake_webhook, { state: 'unknown' }),
});

export class ReceivingPage {
  /** @type {{ observed_at: string, items: ReceivingAgent[] } | null} */ data = null;
  /** @type {string | null} */ selected = null;

  filter = 'all';
  uncertain = false;
  tbody = $('.receiving-list tbody');
  detail = $('.receiving-detail');
  layout = $('.receiving-layout');
  error = $('.receiving-error');

  /**
   * The owner's connection diagnostics: a filtered table of agents, a detail pane and each agent's mailbox.
   * @param {{ api: import('../shared/api-client.js').Api, avatar: (person: ReceivingAgent) => HTMLElement,
   *   openConversation: (agent: ReceivingAgent) => Promise<void>, openWake: (agent: ReceivingAgent) => void }} options
   */
  constructor(options) {
    this.options = options;
    this.mailbox = new AgentMailbox({
      ...options,
      onBack: () => {
        this.showList(true);
        this.render();
        this.focusRow(this.selected);
      },
    });
    this.sync = new PollingScheduler({
      baseDelay: 15000,
      random: () => 0,
      refresh: async (current) => {
        const result = await options.api('/agents/receiving');
        if (!current()) return;
        this.data = result;
        this.uncertain = false;
      },
      onState: ({ status }) => {
        $('button#receiving-refresh').disabled = status === 'syncing';
        if (['retrying', 'offline', 'paused'].includes(status) || (status === 'idle' && this.data))
          this.uncertain = true;
        this.render();
      },
      onUnauthorized: signedOut,
    });
    $('#receiving-refresh').addEventListener(
      'click',
      () => void this.sync.refresh().catch(() => {}),
    );
  }

  start() {
    void this.sync.start().catch(() => {});
  }
  stop() {
    this.mailbox.reset();
    this.showList(true);
    this.sync.stop();
  }
  reset() {
    this.data = null;
    this.selected = null;
    this.uncertain = false;
    this.filter = 'all';
    this.stop();
  }
  availabilityChanged() {
    this.sync.availabilityChanged();
  }
  showList(shown) {
    $('.receiving-header').hidden = this.layout.hidden = !shown;
  }
  focusRow(id) {
    if (id)
      [...this.tbody.querySelectorAll('button')]
        .find((node) => node.dataset.receivingAgent === id)
        ?.focus();
  }
  openMailbox(p) {
    this.selected = p.id;
    this.showList(false);
    this.mailbox.open(p);
  }
  ago(value) {
    return relative(this.data?.observed_at ?? '', value);
  }
  /** @param {string | null | undefined} value */
  stamp(value, label = '') {
    const node = el('span', '', label + this.ago(value));
    if (value) node.title = new Date(value).toLocaleString();
    return node;
  }
  choose(id) {
    this.selected = id;
    this.render();
  }
  /** @param {ReceivingAgent} p */
  pendingCell(p) {
    const cell = tree(
      el('td'),
      el('span', p.active && p.pending_count ? 'receiving-pending' : '', String(p.pending_count)),
    );
    if (p.oldest_pending)
      cell.append(el('small', '', `Oldest: ${this.ago(p.oldest_pending.created_at)}`));
    return cell;
  }
  /** @param {ReceivingAgent} p */
  agentRow(p) {
    const name = button('', 'receiving-agent', () => this.choose(p.id), {
      'data-receiving-agent': p.id,
      'aria-expanded': String(this.selected === p.id),
    });
    const mailboxButton = button(
      'View mailbox',
      'secondary receiving-mailbox-button',
      () => this.openMailbox(p),
      { 'data-mailbox-agent': p.id, 'aria-label': `View mailbox for ${p.name}` },
    );
    return tree(
      el(
        'tr',
        `${p.id === this.selected ? 'selected ' : ''}${p.active ? '' : 'receiving-disabled'}`,
      ),
      tree(
        el('td'),
        tree(
          name,
          this.options.avatar(p),
          tree(
            el('span'),
            el('strong', '', p.name, { 'data-user-content': '' }),
            ...(p.active ? [] : [el('small', '', 'Disabled')]),
          ),
        ),
      ),
      notificationsCell(p),
      this.pendingCell(p),
      tree(
        el('td'),
        this.stamp(p.last_checked_at, 'Last check: '),
        tree(el('small'), this.stamp(p.last_ack_at, 'Last acknowledgment: ')),
      ),
      tree(el('td'), mailboxButton),
    );
  }

  /** @param {ReceivingAgent[]} current */
  renderRows(current) {
    const { filter, tbody, data } = this;
    const empty = $('.receiving-empty');
    const [, match] = filters[filter],
      visible = current.filter(match);
    // A row's two buttons carry different attributes; at most one of them has focus.
    keepFocus(tbody, 'data-mailbox-agent', () =>
      keepFocus(tbody, 'data-receiving-agent', () =>
        tbody.replaceChildren(...visible.map((p) => this.agentRow(p))),
      ),
    );
    empty.hidden = visible.length > 0;
    empty.textContent = !data
      ? 'Loading receiving status…'
      : data.items.length
        ? 'No Agents match this filter.'
        : 'No Agents connected yet. Connect an Agent in Settings.';
  }
  /** @param {ReceivingAgent} p */
  backlog(p) {
    if (!p.active) return 'Disabled';
    if (!p.pending_count) return 'No pending messages';
    const oldest = p.oldest_pending;
    return (
      `${p.pending_count} pending` + (oldest ? ` · oldest ${this.ago(oldest.created_at)}` : '')
    );
  }
  /** The backlog, the inbox check and acknowledgment times, and how to read them. @param {ReceivingAgent} p */
  detailFacts(p) {
    /** @type {[string, string | null | undefined][]} */
    const timeline = [
      ['Last inbox check', p.last_checked_at],
      ['Last acknowledgment', p.last_ack_at],
    ];
    return [
      el('span', p.active && p.pending_count ? 'receiving-pending' : 'fine', this.backlog(p)),
      tree(
        el('dl', 'receiving-timeline'),
        ...timeline.map(([label, value]) =>
          tree(el('div'), el('dt', '', label), tree(el('dd'), this.stamp(value))),
        ),
      ),
      el(
        'p',
        'fine',
        'Latest observations; times may lag by up to 30 seconds. ACK confirms handling, not task correctness.',
      ),
    ];
  }
  /** Open the pending conversation, view the mailbox, or set up message notifications. @param {ReceivingAgent} p */
  detailActions(p) {
    const actions = [];
    if (p.oldest_pending)
      actions.push(
        button(
          'Open pending conversation',
          'primary',
          () =>
            void this.options.openConversation(p).catch((e) => {
              this.error.textContent = e.message;
              this.error.hidden = false;
            }),
          { 'data-receiving-action': 'open' },
        ),
      );
    actions.push(
      button('View mailbox', 'secondary', () => this.openMailbox(p), {
        'data-receiving-action': 'mailbox',
      }),
    );
    if (p.active)
      actions.push(
        button('Message notifications', 'secondary', () => this.options.openWake(p), {
          'data-receiving-action': 'setup',
        }),
      );
    return actions;
  }

  /** @param {ReceivingAgent[]} current */
  renderDetail(current) {
    const { detail, layout, selected } = this;
    keepFocus(detail, 'data-receiving-action', () => {
      const p = current.find((item) => item.id === selected);
      detail.hidden = !p;
      layout.classList.toggle('has-detail', !!p);
      detail.replaceChildren();
      if (!p) return;
      const close = button(
        '×',
        'icon-button',
        () => {
          const id = selected;
          this.choose(null);
          this.focusRow(id);
        },
        { 'data-receiving-action': 'close', 'aria-label': 'Close details' },
      );
      detail.append(
        tree(
          el('header'),
          this.options.avatar(p),
          el('h2', '', p.name, { 'data-user-content': '' }),
          close,
        ),
        ...this.detailFacts(p),
        ...this.detailActions(p),
      );
    });
  }

  render() {
    const { data, uncertain, error } = this;
    const freshness = $('.receiving-actions .fine');
    const filterBar = $('.receiving-filters');
    freshness.textContent = data
      ? `Observed at ${new Date(data.observed_at).toLocaleTimeString()}`
      : 'Loading receiving status…';
    error.hidden = !uncertain;
    error.textContent =
      'Status could not be refreshed. Previous records are stale; current connections are unknown.';

    const items = data?.items ?? [];
    const current = uncertain ? items.map((p) => (p.active ? unknownNow(p) : p)) : items;
    keepFocus(filterBar, 'data-receiving-filter', () =>
      filterBar.replaceChildren(
        ...Object.entries(filters).map(([key, [label, match]]) =>
          button(
            `${label} ${current.filter(match).length}`,
            'secondary',
            () => {
              this.filter = key;
              this.render();
            },
            { 'data-receiving-filter': key, 'aria-pressed': String(this.filter === key) },
          ),
        ),
      ),
    );
    this.renderRows(current);
    this.renderDetail(current);
  }
}

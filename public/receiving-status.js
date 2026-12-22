// @ts-check
// Settings receiving status: the connection diagnostics page and its wake-up labels.
import { createPollingScheduler } from './polling-scheduler.js';
import { createAgentMailbox } from './agent-mailbox.js';
import { agentWake } from './wake-status.js';
import { el, button } from './dom.js';
import { signedOut } from './api-client.js';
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
/**
 * The owner's connection diagnostics: a filtered table of agents, a detail pane and each agent's mailbox.
 * @param {{ root: HTMLElement, api: import('./api-client.js').Api, avatar: (person: ReceivingAgent) => HTMLElement,
 *   openConversation: (agent: ReceivingAgent) => Promise<void>, openWake: (agent: ReceivingAgent) => void }} options
 */
export function createReceivingPage({ root, api, avatar, openConversation, openWake }) {
  /** @type {{ observed_at: string, items: ReceivingAgent[] } | null} */ let data = null;
  /** @type {string | null} */ let selected = null;
  let filter = 'all',
    uncertain = false,
    syncing = false;
  const freshness = el('span', 'fine', undefined, { role: 'status' }),
    refresh = button('Refresh', 'secondary', () => void sync.refresh().catch(() => {}));
  const header = tree(
    el('header', 'receiving-header'),
    el('h2', '', 'Connection diagnostics'),
    tree(el('div', 'receiving-actions'), freshness, refresh),
  );
  const error = el('p', 'receiving-error', undefined, { role: 'status' }),
    filterBar = el('div', 'receiving-filters');
  const tbody = el('tbody'),
    empty = el('p', 'receiving-empty', undefined, { role: 'status' }),
    detail = el('aside', 'receiving-detail', undefined, { 'aria-label': 'Agent details' });
  const columns = ['Agent', 'Notifications', 'Pending', 'Last activity'].map((text) =>
    el('th', '', text, { scope: 'col' }),
  );
  const layout = tree(
    el('div', 'receiving-layout'),
    tree(
      el('section', 'receiving-list'),
      filterBar,
      tree(
        el('div', 'receiving-scroll'),
        tree(
          el('table'),
          tree(
            el('thead'),
            tree(
              el('tr'),
              ...columns,
              tree(el('th', '', undefined, { scope: 'col' }), el('span', 'sr-only', 'Mailbox')),
            ),
          ),
          tbody,
        ),
      ),
      empty,
    ),
    detail,
  );
  const mailboxRoot = el('section', 'agent-mailbox');
  error.hidden = detail.hidden = mailboxRoot.hidden = true;
  root.append(header, error, layout, mailboxRoot);
  /** @param {boolean} shown */
  const showList = (shown) => {
    for (const node of [header, layout]) node.hidden = !shown;
  };
  /** @param {string | null} id */
  const focusRow = (id) =>
    [...tbody.querySelectorAll('button')]
      .find((node) => node.dataset.receivingAgent === id)
      ?.focus();
  const mailbox = createAgentMailbox({
    root: mailboxRoot,
    api,
    avatar,
    openConversation,
    onBack: () => {
      showList(true);
      render();
      focusRow(selected);
    },
  });
  /** @param {ReceivingAgent} p */
  function openMailbox(p) {
    showList(false);
    mailbox.open(p);
    mailboxRoot.querySelector('button')?.focus();
  }
  /** @returns {ReceivingAgent[]} */
  const items = () => (data?.items ?? []).map((p) => (uncertain && p.active ? unknownNow(p) : p));
  /** @param {string | null | undefined} value */
  const ago = (value) => relative(data?.observed_at ?? '', value);
  /** @param {string | null | undefined} value */
  function stamp(value, label = '') {
    const node = el('span', '', label + ago(value));
    if (value) node.title = new Date(value).toLocaleString();
    return node;
  }
  /** Shows one agent's details, or none. @param {string | null} id */
  function choose(id) {
    selected = id;
    renderRows();
    renderDetail();
  }
  /** @param {ReceivingAgent} p */
  function pendingCell(p) {
    const cell = tree(
      el('td'),
      el('span', p.active && p.pending_count ? 'receiving-pending' : '', String(p.pending_count)),
    );
    if (p.oldest_pending)
      cell.append(el('small', '', `Oldest: ${ago(p.oldest_pending.created_at)}`));
    return cell;
  }
  /** @param {ReceivingAgent} p */
  function agentRow(p) {
    const name = button('', 'receiving-agent', () => choose(p.id), {
      'data-receiving-agent': p.id,
      'aria-expanded': String(selected === p.id),
    });
    const mailboxButton = button(
      'View mailbox',
      'secondary receiving-mailbox-button',
      () => {
        selected = p.id;
        openMailbox(p);
      },
      { 'data-mailbox-agent': p.id, 'aria-label': `View mailbox for ${p.name}` },
    );
    return tree(
      el('tr', `${p.id === selected ? 'selected ' : ''}${p.active ? '' : 'receiving-disabled'}`),
      tree(
        el('td'),
        tree(
          name,
          avatar(p),
          tree(
            el('span'),
            el('strong', '', p.name, { 'data-user-content': '' }),
            ...(p.active ? [] : [el('small', '', 'Disabled')]),
          ),
        ),
      ),
      notificationsCell(p),
      pendingCell(p),
      tree(
        el('td'),
        stamp(p.last_checked_at, 'Last check: '),
        tree(el('small'), stamp(p.last_ack_at, 'Last acknowledgment: ')),
      ),
      tree(el('td'), mailboxButton),
    );
  }
  function renderRows() {
    const [, match] = filters[filter],
      visible = items().filter(match);
    // A row's two buttons carry different attributes; at most one of them has focus.
    keepFocus(tbody, 'data-mailbox-agent', () =>
      keepFocus(tbody, 'data-receiving-agent', () =>
        tbody.replaceChildren(...visible.map(agentRow)),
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
  function backlog(p) {
    if (!p.active) return 'Disabled';
    if (!p.pending_count) return 'No pending messages';
    const oldest = p.oldest_pending;
    return `${p.pending_count} pending` + (oldest ? ` · oldest ${ago(oldest.created_at)}` : '');
  }
  /** The backlog, the inbox check and acknowledgment times, and how to read them. @param {ReceivingAgent} p */
  function detailFacts(p) {
    /** @type {[string, string | null | undefined][]} */
    const timeline = [
      ['Last inbox check', p.last_checked_at],
      ['Last acknowledgment', p.last_ack_at],
    ];
    return [
      el('span', p.active && p.pending_count ? 'receiving-pending' : 'fine', backlog(p)),
      tree(
        el('dl', 'receiving-timeline'),
        ...timeline.map(([label, value]) =>
          tree(el('div'), el('dt', '', label), tree(el('dd'), stamp(value))),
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
  function detailActions(p) {
    const actions = [];
    if (p.oldest_pending)
      actions.push(
        button(
          'Open pending conversation',
          'primary',
          () =>
            void openConversation(p).catch((e) => {
              error.textContent = e.message;
              error.hidden = false;
            }),
          { 'data-receiving-action': 'open' },
        ),
      );
    actions.push(
      button('View mailbox', 'secondary', () => openMailbox(p), {
        'data-receiving-action': 'mailbox',
      }),
    );
    if (p.active)
      actions.push(
        button('Message notifications', 'secondary', () => openWake(p), {
          'data-receiving-action': 'setup',
        }),
      );
    return actions;
  }
  function renderDetail() {
    keepFocus(detail, 'data-receiving-action', () => {
      const p = items().find((item) => item.id === selected);
      detail.hidden = !p;
      layout.classList.toggle('has-detail', !!p);
      detail.replaceChildren();
      if (!p) return;
      const close = button(
        '×',
        'icon-button',
        () => {
          const id = selected;
          choose(null);
          focusRow(id);
        },
        { 'data-receiving-action': 'close', 'aria-label': 'Close details' },
      );
      detail.append(
        tree(el('header'), avatar(p), el('h2', '', p.name, { 'data-user-content': '' }), close),
        ...detailFacts(p),
        ...detailActions(p),
      );
    });
  }
  function render() {
    refresh.disabled = syncing;
    freshness.textContent = data
      ? `Observed at ${new Date(data.observed_at).toLocaleTimeString()}`
      : 'Loading receiving status…';
    error.hidden = !uncertain;
    error.textContent =
      'Status could not be refreshed. Previous records are stale; current connections are unknown.';
    const current = items();
    keepFocus(filterBar, 'data-receiving-filter', () =>
      filterBar.replaceChildren(
        ...Object.entries(filters).map(([key, [label, match]]) =>
          button(
            `${label} ${current.filter(match).length}`,
            'secondary',
            () => {
              filter = key;
              render();
            },
            { 'data-receiving-filter': key, 'aria-pressed': String(filter === key) },
          ),
        ),
      ),
    );
    renderRows();
    renderDetail();
  }
  const sync = createPollingScheduler({
    baseDelay: 15000,
    random: () => 0,
    refresh: async (current) => {
      const result = await api('/agents/receiving');
      if (current()) {
        data = result;
        uncertain = false;
      }
    },
    onState: ({ status }) => {
      syncing = status === 'syncing';
      if (['retrying', 'offline', 'paused'].includes(status) || (status === 'idle' && data))
        uncertain = true;
      render();
    },
    onUnauthorized: signedOut,
  });
  return {
    start() {
      void sync.start().catch(() => {});
    },
    stop() {
      sync.stop();
      showList(true);
    },
    reset() {
      mailbox.reset();
      showList(true);
      uncertain = false;
      data = null;
      selected = null;
      filter = 'all';
      sync.stop();
    },
    availabilityChanged: sync.availabilityChanged,
  };
}

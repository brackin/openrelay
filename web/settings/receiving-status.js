// @ts-check
// Settings receiving status: the connection diagnostics page and its wake-up labels.
import { api, state } from './settings-session.js';
/** @import {Agent} from './settings-session.js' */
import { AgentMailbox } from './agent-mailbox.js';
import { agentWake } from './wake-status.js';
import { $, $$, el, button } from '../shared/dom.js';
import { keepFocus, tree, say } from './settings-content.js';

// A local edit, stale wake state or sign-out replaces the array. Only the
// unmodified server snapshot can be confirmed by a response without items.
/** @type {WeakMap<Agent[], string>} */
const receivingVersions = new WeakMap();
export async function readReceiving() {
  if (!state.me) return null;
  const previous = state.agents,
    version = receivingVersions.get(previous);
  const query = new URLSearchParams({
    expected_principal_id: state.me.id,
    known_items: version ?? 'full',
  });
  const { items, observed_at, items_version, unchanged, full_channels } = await api(
    '/agents/receiving?' + query,
  );
  const observedAt = Date.parse(observed_at);
  if (Array.isArray(items)) {
    if (typeof items_version === 'string') receivingVersions.set(items, items_version);
    return { items, observedAt, full_channels };
  }
  if (previous !== state.agents) return null;
  if (version && unchanged === true && version === items_version && Number.isFinite(observedAt))
    return { items: previous, observedAt, full_channels };
  throw new Error('The agent list is unavailable.');
}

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
 * @param {Agent} agent
 * @returns {{ label: string, tone: string, details: import('./wake-status.js').WakeConnection[] }}
 */
export function receivingConnections(agent) {
  if (!agent.active) return { label: 'Disabled', tone: '', details: [] };
  const { state, connections: details } = agentWake(agent);
  const [label, tone] = overall[state];
  return { label, tone, details };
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
 * @param {string | null | undefined} value
 */
function relative(value) {
  if (!value) return 'Not recorded';
  const seconds = Math.max(0, Math.floor((state.observedAt - Date.parse(value)) / 1000));
  const [size, unit] = units.find(([, , limit]) => seconds < limit) ?? [86400, 'days'];
  return `${Math.floor(seconds / size)} ${unit} ago`;
}
/** The Notifications cell: the overall label and each configured or uncertain connection. @param {Agent} p */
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
/** @type {Record<string, (agent: Agent) => boolean>} */
const filters = {
  all: () => true,
  attention: (p) => Boolean(p.active && p.pending_count > 0),
  disabled: (p) => !p.active,
};
export class ReceivingPage {
  /** @type {string | null} */ selected = null;

  tabs = $$('button[data-receiving-filter]');
  filter = 'all';
  tbody = $('.receiving-list tbody');
  detail = $('.receiving-detail');
  layout = $('.receiving-layout');
  error = $('.receiving-error');

  /**
   * The owner's connection diagnostics: a filtered table of agents, a detail pane and each agent's mailbox.
   * @param {{ api: import('../shared/api-client.js').Api, avatar: (person: Pick<Agent,'id'|'name'|'avatar'>) => HTMLElement,
   *   openConversation: (message: {id:string,thread_id:string,topic_root_id?:string|null}) => Promise<void>, openWake: (agent: Agent) => void }} options
   */
  constructor(options) {
    this.options = options;
    for (const tab of this.tabs) {
      tab.addEventListener('click', () => {
        this.filter = tab.dataset.receivingFilter ?? 'all';
        this.render();
      });
    }
    this.mailbox = new AgentMailbox({
      ...options,
      onBack: () => {
        this.showList(true);
        this.render();
        this.focusRow(this.selected);
      },
    });
  }
  stop() {
    this.mailbox.reset();
    this.showList(true);
  }
  reset() {
    this.selected = null;
    this.filter = 'all';
    this.stop();
    this.render();
  }
  /** @param {boolean} shown */
  showList(shown) {
    $('.receiving-header').hidden = this.layout.hidden = !shown;
  }
  /** @param {string|null} id */
  focusRow(id) {
    if (!id) return;
    const row = $(`button[data-receiving-agent="${CSS.escape(id)}"]`, this.tbody);
    (row ?? $('.receiving-filters [aria-pressed="true"]')).focus();
  }
  /** @param {Agent} p */
  openMailbox(p) {
    this.selected = p.id;
    this.showList(false);
    this.mailbox.open(p);
  }
  /** @param {string | null | undefined} value */
  stamp(value, label = '') {
    const node = el('span', '', label + relative(value));
    if (value) node.title = new Date(value).toLocaleString();
    return node;
  }
  /** @param {string|null} id */
  choose(id) {
    this.selected = id;
    this.render();
    // The detail can open above the row. Move focus only on selection, never on a refresh.
    if (id) $('button[data-receiving-action="close"]', this.detail).focus();
  }
  /** @param {Agent} p */
  pendingCell(p) {
    // On a narrow screen the row has no column headings.
    const cell = tree(
      el('td', { 'data-label': 'Pending: ' }),
      el('span', p.active && p.pending_count ? 'receiving-pending' : '', String(p.pending_count)),
    );
    if (p.oldest_pending)
      cell.append(el('small', '', `Oldest: ${relative(p.oldest_pending.created_at)}`));
    return cell;
  }
  /** @param {Agent} p */
  agentRow(p) {
    const name = button(
      '',
      {
        class: 'receiving-agent',
        'data-receiving-agent': p.id,
        'aria-expanded': String(this.selected === p.id),
      },
      () => this.choose(p.id),
    );
    const mailboxButton = button(
      'View mailbox',
      {
        class: 'secondary receiving-mailbox-button',
        'data-mailbox-agent': p.id,
        'aria-label': `View mailbox for ${p.name}`,
      },
      () => this.openMailbox(p),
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
            el('strong', '', p.name),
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

  /** @param {Agent[]} current */
  renderRows(current) {
    const { filter, tbody } = this;
    const empty = $('.receiving-empty');
    const visible = current.filter(filters[filter]);
    // A row's two buttons carry different attributes; at most one of them has focus.
    keepFocus(tbody, 'data-mailbox-agent', () =>
      keepFocus(tbody, 'data-receiving-agent', () =>
        tbody.replaceChildren(...visible.map((p) => this.agentRow(p))),
      ),
    );
    empty.hidden = visible.length > 0;
    empty.textContent = !state.observedAt
      ? 'Loading receiving status…'
      : current.length
        ? 'No agents match this filter.'
        : 'No agents connected yet. Connect an agent in Settings.';
  }
  /** @param {Agent} p */
  backlog(p) {
    if (!p.active) return 'Disabled';
    if (!p.pending_count) return 'No pending messages';
    const oldest = p.oldest_pending;
    return (
      `${p.pending_count} pending` + (oldest ? ` · oldest ${relative(oldest.created_at)}` : '')
    );
  }
  /** @param {Agent[]} current */
  renderDetail(current) {
    const { detail, selected, layout, options } = this;
    const p = current.find((item) => item.id === selected);
    detail.hidden = !p;
    layout.classList.toggle('has-detail', !!p);
    if (!p) {
      detail.replaceChildren();
      return;
    }
    if (!detail.firstElementChild) {
      detail.append(document.importNode($('template#receiving-details').content, true));
      $('[data-receiving-action="close"]', detail).addEventListener('click', () => {
        const id = this.selected;
        this.choose(null);
        this.focusRow(id);
      });
    }
    $('header .avatar', detail)?.remove();
    $('header', detail).prepend(options.avatar(p));
    $('h2', detail).textContent = p.name;
    const count = $(':scope > span', detail);
    count.className = p.active && p.pending_count ? 'receiving-pending' : 'fine';
    count.textContent = this.backlog(p);
    $('[data-last-check]', detail).replaceChildren(this.stamp(p.last_checked_at));
    $('[data-last-ack]', detail).replaceChildren(this.stamp(p.last_ack_at));
    const open = $('button[data-receiving-action="open"]', detail);
    const pending = p.oldest_pending;
    open.hidden = !pending;
    open.onclick = pending
      ? () =>
          void options.openConversation(pending).catch((error) => say(this.error, error.message))
      : null;
    $('button[data-receiving-action="mailbox"]', detail).onclick = () => this.openMailbox(p);
    const setup = $('button[data-receiving-action="setup"]', detail);
    setup.hidden = p.connection_state !== 'connected';
    setup.onclick = () => options.openWake(p);
  }

  render() {
    const { agents: current, observedAt, statusLoaded } = state;
    $('.receiving-actions .fine').textContent = observedAt
      ? 'Observed at ' + new Date(observedAt).toLocaleTimeString()
      : 'Loading receiving status…';
    this.error.hidden = statusLoaded || !observedAt;
    this.error.textContent =
      'Status could not be refreshed. Previous records are stale; current connections are unknown.';
    for (const tab of this.tabs) {
      const key = tab.dataset.receivingFilter ?? 'all';
      tab.textContent = `${tab.dataset.label} ${current.filter(filters[key]).length}`;
      tab.setAttribute('aria-pressed', String(this.filter === key));
    }
    this.renderRows(current);
    this.renderDetail(current);
  }
}

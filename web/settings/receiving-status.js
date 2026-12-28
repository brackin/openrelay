// @ts-check
// The owner’s agent list and expanded connection diagnostics share a snapshot.
import {
  api,
  state,
  activity,
  agentsByName,
  agentStatus,
  dateText,
  isOwner,
} from './settings-session.js';
/** @import {Agent} from './settings-session.js' */
import { copyField, keepFocus, profileIcon, tree } from './settings-content.js';
import { $, $$, setText, el, button, icon, reconcileChildren } from '../shared/dom.js';
import { checkPrompt, manualCheck } from '../shared/manual-check.js';
import { ago, messageTime } from '../shared/time.js';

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

// The saved #receiving link expands the same list. No second directory or clock.
export class AgentDirectory {
  tabs = $$('button[data-receiving-filter]');
  filter = 'all';
  /** @param {{openAgent:(agent:Agent)=>void, openMailbox:(agent:Agent)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    $('#show-archived').addEventListener('change', () => this.render());
    for (const tab of this.tabs) {
      tab.addEventListener('click', () => {
        this.filter = tab.dataset.receivingFilter ?? 'all';
        this.render();
      });
    }
  }

  get expanded() {
    return isOwner() && location.hash === '#receiving';
  }

  showDiagnostics() {
    const section = $('#receiving'),
      expanded = this.expanded;
    if (!section.hidden === expanded) return false;
    section.hidden = !expanded;
    $('a[href="#receiving"]').hidden = expanded;
    this.filter = 'all';
    this.render();
    return true;
  }

  /** @param {Agent} agent @param {ReturnType<typeof agentStatus>} status @param {boolean} showDiagnostics */
  subtitle(agent, { label, wake }, showDiagnostics) {
    const status = el('span', 'agent-delivery', label);
    if (wake?.state === 'attention') status.classList.add('attention');
    const subtitle = tree(el('span', 'agent-activity'), status);
    if (!state.statusLoaded) return subtitle;
    if (agent.pending_count || showDiagnostics)
      subtitle.append(' · ', waitingLabel(agent, wake, showDiagnostics));
    if (wake && (!agent.pending_count || showDiagnostics))
      appendActivity(subtitle, agent, showDiagnostics);
    return subtitle;
  }
  /** @param {Agent} agent @param {boolean} showDiagnostics @param {HTMLElement} [previous] */
  agentRow(agent, showDiagnostics, previous) {
    const delivery = agentStatus(agent);
    const row = button(
      '',
      {
        class: 'agent-name-button',
        'data-agent-id': agent.id,
        'data-agent-action': 'details',
        'aria-haspopup': 'dialog',
      },
      () => this.actions.openAgent(agent),
    );
    const subtitle = this.subtitle(agent, delivery, showDiagnostics);
    const info = tree(el('span', 'agent-info'), el('strong', '', agent.name), subtitle);
    row.append(profileIcon(agent), info);
    if (!showDiagnostics && nextAction(agent, delivery.wake) === 'check')
      return manualRow(agent, row, previous);
    row.append(icon('m9 5 7 7-7 7'));
    const card = tree(el('article', 'agent-card'), row);
    if (showDiagnostics) {
      if (state.statusLoaded)
        info.append(
          el('span', 'agent-diagnostics', diagnosticSummary(agent, delivery.wake?.connections)),
        );
      card.append(
        button(
          'Mailbox',
          {
            class: 'text-button receiving-mailbox-button',
            'data-mailbox-agent': agent.id,
            'aria-label': 'View mailbox for ' + agent.name,
          },
          () => this.actions.openMailbox(agent),
        ),
      );
    }
    return card;
  }
  render() {
    const list = $('#agent-list'),
      toggle = $('input#show-archived');
    const all = agentsByName(),
      active = all.filter((agent) => !agent.archived_at);
    const archived = all.length !== active.length;
    const showDiagnostics = this.expanded;
    if (!archived) toggle.checked = false;
    $('.show-archived').hidden = !archived || showDiagnostics;
    const visible = showDiagnostics ? this.visible(all) : toggle.checked ? all : active;
    const previous = new Map(
      Array.from($$('[data-inbox-check]', list), (card) => [card.dataset.inboxCheck, card]),
    );
    keepFocus(list, 'data-mailbox-agent', () =>
      keepFocus(list, 'data-agent-id', () =>
        reconcileChildren(
          list,
          visible.map((agent) => this.agentRow(agent, showDiagnostics, previous.get(agent.id))),
        ),
      ),
    );
    this.renderSummary(all.length, active.length, visible.length);
  }
  /** @param {number} total @param {number} active @param {number} visible */
  renderSummary(total, active, visible) {
    const showDiagnostics = this.expanded;
    $('#agent-count').textContent = state.statusLoaded
      ? String(showDiagnostics ? total : active)
      : '–';
    $('#no-agents').hidden = !state.statusLoaded || visible > 0 || (showDiagnostics && total > 0);
    $('.receiving-empty').hidden = !showDiagnostics || !total || !!visible;
  }
  /** @param {Agent[]} agents */
  visible(agents) {
    const { observedAt, statusLoaded } = state;
    setText(
      $('.receiving-actions .fine'),
      observedAt ? 'Updated ' + new Date(observedAt).toLocaleTimeString() : 'Checking connections…',
    );
    const error = $('.receiving-error');
    error.hidden = statusLoaded || !observedAt;
    setText(error, 'Showing the last update. Current connections are unknown.');
    /** @type {Record<string,Agent[]>} */
    const groups = { all: agents, attention: [], disabled: [] };
    for (const agent of agents) {
      if (!agent.active) groups.disabled.push(agent);
      else if (agent.pending_count > 0) groups.attention.push(agent);
    }
    for (const tab of this.tabs) {
      const key = tab.dataset.receivingFilter ?? 'all';
      tab.setAttribute('aria-pressed', String(this.filter === key));
      setText(tab, tab.dataset.label + ' ' + groups[key].length);
    }
    return groups[this.filter];
  }
}

// Keep a selected fallback prompt and its keyboard focus across status refreshes.
/** @param {Agent} agent @param {HTMLButtonElement} row @param {HTMLElement} [previous] */
function manualRow(agent, row, previous) {
  const label = 'Copy prompt for ' + agent.name;
  if (previous) {
    $('.agent-name-button', previous).replaceWith(row);
    $('.text-button', previous).setAttribute('aria-label', label);
    return previous;
  }
  const { copy, input, result } = manualCheck(agent.id);
  copy.setAttribute('aria-label', label);
  input.rows = 5;
  result.className = 'fine';
  return tree(
    el('article', { class: 'agent-card', 'data-inbox-check': agent.id }),
    row,
    copy,
    input,
    result,
  );
}

/** @param {HTMLElement} subtitle @param {Agent} agent @param {boolean} showDiagnostics */
function appendActivity(subtitle, agent, showDiagnostics) {
  const stamp = agent.last_checked_at ?? agent.last_sent_at;
  if (!stamp && !showDiagnostics) return;
  const last = el('span', '', activity(agent));
  if (stamp) last.title = dateText(stamp);
  subtitle.append(' · ', last);
}

/** @param {Agent} agent @param {ReturnType<typeof agentStatus>['wake']} wake @param {boolean} showDiagnostics */
function waitingLabel(agent, wake, showDiagnostics) {
  const pending = agent.pending_count;
  const emphasis = pending && wake?.state !== 'connected';
  const since = showDiagnostics && messageTime(agent.oldest_pending?.created_at);
  return el(
    'span',
    emphasis ? 'agent-waiting' : '',
    pending + ' waiting' + (since ? ' since ' + since : ''),
  );
}

/** Additional delivery evidence is only shown with diagnostics expanded.
 * @param {Agent} agent @param {import('./wake-status.js').WakeConnection[]} [connections] */
function diagnosticSummary(agent, connections = []) {
  const { observedAt } = state;
  const methods = connections
    .filter((method) => method.configured || method.uncertain)
    .map((method) => method.label + ' · ' + method.text);
  const acknowledged = ago(agent.last_ack_at, observedAt);
  methods.push(acknowledged ? 'Last marked handled ' + acknowledged : 'Nothing marked handled yet');
  return methods.join(' · ');
}

/** @param {{id:string,thread_id:string,topic_root_id?:string|null}} message */
export function conversationLink(message) {
  const target = new URLSearchParams({ thread: message.thread_id, message: message.id });
  if (message.topic_root_id) target.set('topic', message.topic_root_id);
  return '/#' + target;
}

/** @param {string} id @param {string | null | undefined} date */
function setObservation(id, date) {
  const cell = $('#' + id);
  setText(cell, state.statusLoaded ? ago(date, state.observedAt) || 'Never' : '–');
  cell.title = state.statusLoaded && date ? dateText(date) : '';
}

export function clearInboxPrompt() {
  const field = $('textarea#agent-check-prompt');
  field.hidden = true;
  field.value = '';
  $('#agent-check-status').textContent = '';
}

// Scope the request to this agent and instance. Nothing from the mailbox, URL
// fragment, profile name or private setup prompt belongs on the clipboard.
/** @param {Agent} agent */
export function copyInboxPrompt(agent) {
  const check = $('#agent-check');
  if (check.hidden || !state.statusLoaded) return;
  const field = $('textarea#agent-check-prompt');
  field.value = checkPrompt(agent.id);
  void copyField(field, $('#agent-check-status'), {
    copied: 'Copied. Paste in the agent’s app.',
    fallback: 'Copy the prompt above and paste it in the agent’s app.',
    current: () =>
      $('dialog#agent-dialog').open && !check.hidden && !!$('#agent-test-panel').hidden,
    onFallback: () => {
      field.hidden = false;
    },
  });
}

// Promote existing controls above the detail sections. Keep their original listeners
// and only move them when the action changes, so a refresh keeps keyboard focus.
/** @param {HTMLElement} control @param {string} home @param {boolean} promoted */
function promote(control, home, promoted) {
  const anchor = promoted ? $('#agent-check') : $(home);
  if (control.parentElement === anchor.parentElement) return;
  if (promoted) anchor.before(control);
  else anchor.after(control);
}

/** @param {Agent} agent @param {ReturnType<typeof agentStatus>['wake']} wake */
function nextAction(agent, wake) {
  if (!wake) return 'access';
  if (wake.state === 'attention') return 'fix';
  if (!agent.pending_count) return 'chat';
  if (wake.state === 'waiting') return 'check';
  return agent.oldest_pending ? 'open' : 'chat';
}

/** @param {Agent} agent @param {ReturnType<typeof nextAction>} action */
function renderPriority(agent, action) {
  const fix = action === 'fix',
    open = action === 'open',
    manual = action === 'check';
  const notifications = $('#agent-detail-wake'),
    conversation = $('#agent-open-waiting');
  promote(notifications, '#agent-connection-title', fix);
  notifications.className = fix ? 'button primary small' : 'agent-detail-section';
  setText($('span', notifications), fix ? 'Fix notifications' : 'Automatic notifications');
  promote(conversation, '#agent-advanced .receiving-timeline', open);
  conversation.className = open ? 'button primary small' : 'text-button';
  const check = $('#agent-check');
  check.hidden = !manual && !fix;
  check.className = manual ? 'button primary small' : 'text-button';
  if (check.hidden) clearInboxPrompt();
  else setText(check, 'Copy prompt for ' + agent.name);
  const chat = $('a#agent-chat');
  chat.hidden = action === 'access';
  if (chat.hidden) chat.removeAttribute('href');
  else chat.href = '/#dm=' + encodeURIComponent(agent.id);
  chat.className = action === 'chat' ? 'button primary small' : 'text-button';
}

/** @param {Agent} agent */
function renderAccess(agent) {
  const connection = agent.archived_at ? 'archived' : agent.connection_state;
  const archived = connection === 'archived',
    connected = connection === 'connected',
    invited = connection === 'invited',
    enable = connection === 'disabled';
  $('#agent-detail-wake').hidden = $('#agent-detail-update').hidden = !connected;
  $('#agent-detail-remove').hidden = !invited;
  $('#agent-detail-archive').hidden = invited;
  $('#agent-detail-archive').textContent = archived ? 'Restore agent' : 'Archive agent';
  const access = $('#agent-detail-disable');
  access.hidden = archived || (!agent.active && !enable);
  setText(access, agent.active ? 'Disable agent' : 'Enable agent');
  promote(access, '#agent-detail-skill', enable);
  access.className = enable ? 'button primary small' : 'text-button danger-text';
  renderReconnect(connection);
  return connected;
}

/** @param {Agent['connection_state'] | 'archived'} connection */
function renderReconnect(connection) {
  const reconnect = $('#agent-reconnect');
  const hidden = connection === 'archived' || connection === 'disabled';
  const connected = connection === 'connected';
  reconnect.hidden = $('#agent-local-mcp').hidden = $('#agent-detail-invite').hidden = hidden;
  promote(reconnect, '#agent-update', !connected);
  reconnect.className = connected ? 'agent-detail-section' : 'button primary small';
  const setup = connection === 'invited' ? 'Continue setup' : 'Reconnect';
  setText($('span', reconnect), connected ? 'Connection options' : setup);
}

/** @param {Agent} agent */
export function renderAgentFacts(agent) {
  const status = agentStatus(agent);
  $('#agent-detail-id').textContent = `Agent ID: ${agent.id}`;
  $('#agent-detail-icon').replaceChildren(profileIcon(agent));
  $('#agent-detail-title').textContent = agent.name;
  const label = $('#agent-detail-status');
  setText(label, status.label);
  label.classList.toggle('attention', status.wake?.state === 'attention');
  $('#agent-detail-activity').textContent = status.help;
  setObservation('agent-last-check', agent.last_checked_at);
  setObservation('agent-last-sent', agent.last_sent_at);
  setObservation('agent-last-ack', agent.last_ack_at);
  setObservation('agent-waiting-since', agent.oldest_pending?.created_at);
  const count = state.statusLoaded ? String(agent.pending_count ?? '–') : '–';
  $('#agent-waiting').textContent = count;
  $('#agent-mailbox').setAttribute('aria-label', 'View mailbox, ' + count + ' waiting');
  $('#agent-open-waiting').hidden = $('#agent-oldest').hidden =
    !state.statusLoaded || !agent.oldest_pending;
  renderPriority(agent, nextAction(agent, status.wake));
  return renderAccess(agent);
}

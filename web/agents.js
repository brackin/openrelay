// @ts-check
// Settings page controller (/agents.html): sections for agents (#agent=, #connect-agent, #wake-agent=,
// owner diagnostics at #receiving), shared instructions (#instructions) and Workspace (#access).
import { onSignedOut } from './shared/api-client.js';
import { profileIcon, keepFocus, tree } from './settings/settings-content.js';
import {
  state,
  api,
  isOwner,
  dateText,
  setError,
  agentsByName,
  agentStatus,
  activity,
} from './settings/settings-session.js';
import { readReceiving } from './settings/receiving-status.js';
import { badge, resetPreferences } from './settings/settings-preferences.js';
import { AgentConnection } from './settings/agent-connection.js';
import { connectionPath } from './settings/agent-setup.js';
import { AgentDetails } from './settings/agent-details.js';
/** @typedef {import('./settings/settings-session.js').Agent} Agent */
import * as access from './settings/access.js';
import { forgetIdentityDrafts } from './chat/draft-store.js';
import { SharedInstructions } from './settings/shared-instructions.js';
import { WakeDialog } from './settings/wake-dialog.js';
import { $, el, button, icon, wireSkipLink } from './shared/dom.js';
import { watchPage } from './shared/pwa.js';
import { wireSubmitShortcut } from './shared/submit-shortcut.js';
wireSubmitShortcut();
onSignedOut(handleError);
const shared = new SharedInstructions({
  setBusy,
  handleError,
  renderSettingsView,
  onSaved: () => void refresh({ force: true }),
});
const wakeDialog = new WakeDialog({
  root: $('dialog#wake-dialog'),
  api,
  isOwner,
  getReceiving: (id) => state.agents.find((agent) => agent.id === id),
  onChange: () => refresh({ force: true }),
  formatDate: dateText,
});
access.init(() => {
  const id = state.me?.id;
  showSignedOut();
  forgetIdentityDrafts(id);
});

const reload = () => refresh({ force: true });
/** @param {Agent} agent */
const notify = (agent) => void wakeDialog.open(agent);
const connection = new AgentConnection({
  setBusy,
  refresh: reload,
  handleError,
  openAgent: (agent, test) => details.openAgent(agent, test),
  notify,
});
const details = new AgentDetails({
  refresh: reload,
  renderAgents,
  notify,
  keys: (agent) => access.showAgentKeys(agent),
  connect(agent, mode) {
    connection.openConnection(agent);
    if (mode === 'stdio') {
      const host = $('select#setup-host');
      host.value = 'stdio';
      host.dispatchEvent(new Event('change'));
      host.focus();
    } else if (mode === 'invite' && agent) {
      const host = $('select#setup-host');
      if (connectionPath(host.value, location).path !== 'cli') host.value = 'terminal';
      void connection.invite(agent);
    }
  },
});
// Without a message, sends the person to the one sign-in page, which returns here afterwards.
function showSignedOut(message = '') {
  shared.reset();
  resetPreferences();
  state.epoch++;
  state.me = null;
  clearTimeout(refreshTimer);
  state.agents = [];
  state.statusLoaded = false;
  state.observedAt = 0;
  access.reset();
  details.reset();
  connection.reset();
  wakeDialog.reset();
  for (const id of ['agent-list', 'setup-agent']) $('#' + id).replaceChildren();
  $('#workspace').hidden = true;
  $('#loading').hidden = Boolean(message);
  if (!message) {
    location.replace(
      '/manage.html#return=' + encodeURIComponent(location.pathname + location.hash),
    );
    return;
  }
  $('#load-error').hidden = false;
  $('#load-error-message').textContent = message;
}
/** @param {import('./shared/api-client.js').ApiError} error */
function handleError(error, scope = 'action') {
  if (error.status === 401) showSignedOut();
  else setError(error.message, scope);
}

/** @param {Agent} agent */
function agentRow(agent) {
  const { label, help } = agentStatus(agent);
  const row = button('', 'agent-name-button', () => details.openAgent(agent), {
    'data-agent-id': agent.id,
    'data-agent-action': 'details',
    'aria-haspopup': 'dialog',
  });
  const subtitle = el(
    'span',
    'agent-activity',
    agent.connection_state === 'connected' ? activity(agent) : help,
  );
  const stamp = agent.last_checked_at ?? agent.last_sent_at;
  if (stamp) subtitle.title = dateText(stamp);
  const pending = agent.pending_count;
  if (state.statusLoaded && pending) subtitle.append(' · ' + pending + ' waiting');
  const status = el('span', 'agent-delivery', label);
  if (label === 'Needs attention') status.classList.add('attention');
  if (label === 'Automatic') status.classList.add('automatic');
  return tree(
    el('article', 'agent-card'),
    tree(
      row,
      profileIcon(agent),
      tree(el('span', 'agent-info'), el('strong', '', agent.name), subtitle),
      status,
      icon('m9 5 7 7-7 7'),
    ),
  );
}
function renderAgents() {
  const list = $('#agent-list'),
    archived = state.agents.some((agent) => Boolean(agent.archived_at)),
    toggle = /** @type {HTMLInputElement} */ ($('#show-archived'));
  if (!archived) toggle.checked = false;
  $('.show-archived').hidden = !archived;
  const visible = agentsByName().filter((agent) => toggle.checked || !agent.archived_at);
  keepFocus(list, 'data-agent-id', () => list.replaceChildren(...visible.map(agentRow)));
  const activeCount = state.agents.filter((agent) => !agent.archived_at).length;
  $('#agent-count').textContent = state.statusLoaded ? String(activeCount) : '–';
  $('#no-agents').hidden = !state.statusLoaded || visible.length > 0;
  if ($('dialog#connect-dialog').open) connection.updateSetupProgress();
  details.updateAgentDetail();
  if (!$('#receiving').hidden) access.receivingPage.render();
}
/** @param {boolean} value */
function setBusy(value) {
  state.mutationBusy = value;
  for (const control of /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll(
      '#new-agent-icons button, #connect-close, #add-agent, #create-agent, #agent-name, #close-invitation, #setup-host, #setup-agent, #setup-replace, #setup-test, #cancel-agent',
    )
  ))
    control.disabled = value;
  shared.render();
  renderAgents();
}
/** @param {any} value */
const unavailable = (value) => ({ ...value, load_error: true });
/** Keeps the last receiving observations but marks every wake-up status unknown. */
function markReceivingUnavailable() {
  state.statusLoaded = false;
  state.agents = state.agents.map((agent) => ({
    ...agent,
    native_wake: unavailable(agent.native_wake),
    event_wake: unavailable(agent.event_wake),
  }));
  wakeDialog.unavailable();
}
/** @param {() => boolean} current */
async function refreshAgents(current) {
  try {
    const snapshot = await readReceiving();
    if (!current() || !snapshot) return false;
    state.agents = snapshot.items;
    state.observedAt = snapshot.observedAt || Date.now();
    state.statusLoaded = true;
    if (paused() && settingsView() === 'receiving') {
      markReceivingUnavailable();
      return false;
    }
    await wakeDialog.update();
    return true;
  } catch (error) {
    if (!current()) return false;
    // The session expired, lost owner access or no longer matches the page.
    if ([401, 403, 409].includes(error.status)) {
      showSignedOut();
      return false;
    }
    markReceivingUnavailable();
    setError(
      'Agent status could not be loaded. Shared instructions are still available. Retry to refresh status.',
      'refresh',
    );
    return false;
  } finally {
    if (current()) renderAgents();
  }
}
/** Shows the shared instructions and, for the owner, the agents; then clears a refresh error. @param {() => boolean} current */
async function loadPage(current) {
  const [skill, agents] = await Promise.allSettled([
    shared.latest(),
    isOwner() ? refreshAgents(current) : Promise.resolve(true),
  ]);
  if (!current()) return;
  if (agents.status === 'rejected') throw agents.reason;
  if (skill.status === 'rejected') throw skill.reason;
  shared.display(skill.value);
  if (!agents.value) return;
  if (state.errorScope !== 'action') setError();
}
// Settings and diagnostics share one request and one clock. A refresh after a
// write supersedes older snapshots. Resume events coalesce while one is in flight.
const refreshButton = $('button#receiving-refresh');
let refreshTimer = 0,
  retryDelay = 0,
  resumePending = false;
const paused = () => document.hidden || !navigator.onLine;
function canRefresh(force) {
  return state.me && !state.mutationBusy && (force || (!state.refreshRequest && !paused()));
}
async function refresh({ force = false } = {}) {
  if (!canRefresh(force)) return;
  clearTimeout(refreshTimer);
  refreshButton.disabled = true;
  resumePending = false;
  const request = Symbol(),
    epoch = state.epoch,
    current = () => epoch === state.epoch && state.refreshRequest === request;
  state.refreshRequest = request;
  try {
    await loadPage(current);
  } catch (error) {
    if (current()) handleError(error, 'refresh');
  } finally {
    if (current()) {
      state.refreshRequest = null;
      refreshButton.disabled = false;
      if (!paused()) scheduleRefresh();
    }
  }
}
function scheduleRefresh() {
  const diagnostics = settingsView() === 'receiving';
  const delay = diagnostics ? 15000 : 20000;
  retryDelay = diagnostics && !state.statusLoaded ? Math.min((retryDelay || delay) * 2, 300000) : 0;
  refreshTimer = window.setTimeout(
    () => {
      if (!paused()) void details.agentTest.inspect();
      void refresh();
    },
    resumePending ? 0 : retryDelay || delay,
  );
}
// Settings sections: [section, tab]. Connection diagnostics open from Agents.
const views = {
  agents: ['agents-section', 'agents-tab'],
  instructions: ['instructions', 'instructions-tab'],
  access: ['access', 'access-tab'],
  receiving: ['receiving', 'agents-tab'],
};
/** @returns {keyof typeof views} */
function settingsView() {
  if (location.hash === '#access' || (location.hash === '#receiving' && isOwner()))
    return /** @type {'access' | 'receiving'} */ (location.hash.slice(1));
  return isOwner() && location.hash !== '#instructions' ? 'agents' : 'instructions';
}
function renderSettingsView() {
  const view = settingsView(),
    [, tab] = views[view];
  for (const [name, [section]] of Object.entries(views)) $('#' + section).hidden = name !== view;
  $('#agents-tab').hidden = !isOwner();
  for (const id of ['agents-tab', 'instructions-tab', 'access-tab']) {
    if (id === tab) $('#' + id).setAttribute('aria-current', 'page');
    else $('#' + id).removeAttribute('aria-current');
  }
  if (state.me) access.show(view);
}
/** @param {string | null} id */
function findAgent(id) {
  const agent = state.agents.find((item) => item.id === id);
  if (!agent) setError('This agent is not available in your workspace.');
  return agent;
}
function openSetupLink() {
  if (location.hash === '#connect-agent') connection.openConnection();
  if (location.hash === '#first-agent') connection.openConnection(firstAgent());
}
function firstAgent() {
  return state.agents.length === 1 ? state.agents[0] : undefined;
}
async function routeSettings() {
  renderSettingsView();
  if (!state.me) return;
  const id = new URLSearchParams(location.hash.slice(1)).get('agent');
  if ($('dialog#agent-dialog').open && settingsView() !== 'agents')
    $('dialog#agent-dialog').close();
  if (id && isOwner()) {
    const agent = findAgent(id);
    if (agent && details.detailAgent?.id !== id) details.openAgent(agent);
  }
  if (isOwner()) openSetupLink();
  await consumeWakeLink();
}
async function consumeWakeLink() {
  const params = new URLSearchParams(location.hash.slice(1)),
    id = params.get('wake-agent');
  if (!id || !state.me) return;
  if (!isOwner()) {
    setError('Only the owner can configure wake-ups.');
    return;
  }
  const agent = findAgent(id);
  if (!agent) return;
  params.delete('wake-agent');
  history.replaceState(null, '', location.pathname + (params.size ? '#' + params : ''));
  if (agent.connection_state !== 'connected') {
    setError(`${agent.name} isn’t connected yet. Connect it, then set up message notifications.`);
    return;
  }
  await wakeDialog.open(agent);
}

wireSkipLink();
window.addEventListener('hashchange', () => {
  void routeSettings();
  if (settingsView() === 'receiving' || retryDelay) void refresh();
});
async function boot() {
  const epoch = state.epoch;
  try {
    const { principal } = await api('/me');
    if (epoch !== state.epoch) return;
    state.me = principal;
    if (isOwner()) {
      details.agentTest.start(principal.id);
      connection.invitations.start(principal.id);
    }
    badge.setIdentity(principal);
    access.reset();
    void badge.refresh();
    $('#browser-push').hidden = principal.kind === 'agent';
    state.epoch++;
    state.refreshRequest = null;
    state.mutationBusy = false;
    shared.start();
    $('#loading').hidden = true;
    $('#load-error').hidden = true;
    $('#workspace').hidden = false;
    renderSettingsView();
    $('#owner-actions').hidden = !isOwner();
    await refresh({ force: true });
    if (!state.me) return;
    if (shared.editing && !location.hash) location.hash = 'instructions';
    await routeSettings();
  } catch (error) {
    if (epoch === state.epoch) showSignedOut(error.status === 401 ? '' : error.message);
  }
}
$('#show-archived').addEventListener('change', () => renderAgents());
$('#retry-refresh').addEventListener('click', () => {
  setError();
  void refresh({ force: true });
});
$('#retry-load').addEventListener('click', () => {
  $('#load-error').hidden = true;
  $('#loading').hidden = false;
  void boot();
});
refreshButton.addEventListener('click', () => void refresh());
function resumeSettings() {
  if (paused()) {
    clearTimeout(refreshTimer);
    if (state.statusLoaded && settingsView() === 'receiving') {
      markReceivingUnavailable();
      renderAgents();
    }
    return;
  }
  retryDelay = 0;
  void connection.invitations.check();
  void details.agentTest.inspect();
  if (state.refreshRequest) resumePending = true;
  else void refresh();
}
watchPage(() => {
  void badge.refresh();
  void access.refresh();
}, resumeSettings);
window.addEventListener('focus', badge.refresh);
window.addEventListener('offline', () => {
  resumeSettings();
  if (state.me) setError('You’re offline. Your draft is kept on this page.', 'refresh');
});
void boot();

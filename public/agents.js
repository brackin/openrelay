// @ts-check
// Settings page controller (/agents.html): sections for agents (#agent=, #connect-agent, #wake-agent=,
// owner diagnostics at #receiving), shared instructions (#instructions) and Workspace (#access).
import { onSignedOut } from './api-client.js';
import { profileIcon, keepFocus, tree } from './settings-content.js';
import {
  state,
  api,
  isOwner,
  dateText,
  setError,
  byName,
  agentStatus,
  activity,
} from './settings-session.js';
import { badge, resetPreferences } from './settings-preferences.js';
import { AgentConnection } from './agent-connection.js';
import { AgentDetails } from './agent-details.js';
/** @typedef {import('./settings-session.js').Agent} Agent */
import { createAccess } from './access.js';
import { forgetIdentityDrafts } from './draft-store.js';
import { createSharedInstructions } from './shared-instructions.js';
import { createWakeDialog } from './wake-dialog.js';
import { $, el, button, icon } from './dom.js';
import { wireSubmitShortcut } from './submit-shortcut.js';
wireSubmitShortcut();
onSignedOut(handleError);
const shared = createSharedInstructions({
  api,
  dateText,
  setBusy,
  clearError: () => setError(),
  handleError,
  renderSettingsView,
  onSaved: () => void refresh({ force: true }),
});
const wakeDialog = createWakeDialog({
  root: $('dialog#wake-dialog'),
  api,
  isOwner,
  getReceiving: (id) => state.agents.find((agent) => agent.id === id),
  onChange: () => refresh({ force: true }),
  formatDate: dateText,
});
const access = createAccess({
  api,
  onSignOut: () => {
    const id = state.me?.id;
    showSignedOut();
    forgetIdentityDrafts(id);
  },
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
      $('details#advanced-connections').open = true;
      void connection.invite(agent);
    }
  },
});
// Without a message, sends the person to the one sign-in page, which returns here afterwards.
function showSignedOut(message = '') {
  shared.reset();
  resetPreferences();
  access.setIdentity(null);
  state.epoch++;
  state.me = null;
  state.agents = [];
  state.statusLoaded = false;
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
/** @param {import('./api-client.js').ApiError} error */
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
  const name = tree(el('span', 'agent-name'), el('strong', '', agent.name));
  const pending = agent.pending_count;
  if (state.statusLoaded && pending) name.append(el('span', 'agent-pending', pending + ' waiting'));
  const status = el('span', 'agent-delivery', label);
  if (label === 'Needs attention') status.classList.add('attention');
  if (label === 'Automatic') status.classList.add('automatic');
  return tree(
    el('article', 'agent-card'),
    tree(
      row,
      profileIcon(agent),
      tree(el('span', 'agent-info'), name, subtitle),
      status,
      icon('m9 5 7 7-7 7'),
    ),
  );
}
function renderAgents() {
  const list = $('#agent-list');
  keepFocus(list, 'data-agent-id', () => list.replaceChildren(...state.agents.map(agentRow)));
  $('#agent-count').textContent = state.statusLoaded ? String(state.agents.length) : '–';
  $('#no-agents').hidden = !state.statusLoaded || state.agents.length > 0;
  connection.updateSetupProgress();
  details.updateAgentDetail();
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
  shared.setBusy(value);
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
/**
 * Loads the agents and their receiving status; false if the status could not be loaded, or the
 * page went stale before it was.
 * @param {() => boolean} current
 */
async function loadAgents(current) {
  try {
    const { items, observed_at } = await api('/agents/receiving');
    if (!current()) return false;
    if (!Array.isArray(items)) throw new Error('The agent list is unavailable.');
    state.agents = [...items].sort(byName);
    state.observedAt = Date.parse(observed_at) || Date.now();
    state.statusLoaded = true;
    await wakeDialog.update();
    return true;
  } catch (error) {
    if (!current()) return false;
    if (error.status === 401) throw error;
    markReceivingUnavailable();
    return false;
  }
}
/** Shows the owner's agents; false when the refresh stops here. @param {() => boolean} current */
async function refreshAgents(current) {
  const loaded = await loadAgents(current);
  if (!current()) return false;
  renderAgents();

  if (!loaded)
    setError(
      'Agent status could not be loaded. Shared instructions are still available. Retry to refresh status.',
      'refresh',
    );
  return loaded;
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
// A refresh after a write supersedes an older snapshot still in flight.
// Ordinary background checks never overlap.
const canRefresh = (force) =>
  state.me !== null &&
  !state.mutationBusy &&
  (force || (!state.refreshRequest && !document.hidden));
async function refresh({ force = false } = {}) {
  if (!canRefresh(force)) return;
  const request = Symbol(),
    epoch = state.epoch,
    current = () => epoch === state.epoch && state.refreshRequest === request;
  state.refreshRequest = request;
  try {
    await loadPage(current);
  } catch (error) {
    if (current()) handleError(error, 'refresh');
  } finally {
    if (current()) state.refreshRequest = null;
  }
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
  await wakeDialog.open(agent);
}

window.addEventListener('hashchange', () => {
  void routeSettings();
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
    access.setIdentity(principal);
    void badge.refresh();
    $('#browser-push').hidden = principal.kind === 'agent';
    state.epoch++;
    state.refreshRequest = null;
    state.mutationBusy = false;
    shared.start(principal);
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
$('#retry-refresh').addEventListener('click', () => {
  setError();
  void refresh({ force: true });
});
$('#retry-load').addEventListener('click', () => {
  $('#load-error').hidden = true;
  $('#loading').hidden = false;
  void boot();
});
function resumeSettings() {
  void connection.invitations.check();
  void details.agentTest.inspect();
  void refresh();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) resumeSettings();
});
window.addEventListener('online', resumeSettings);
window.addEventListener('offline', () => {
  if (state.me) setError('You’re offline. Your draft is kept on this page.');
});
setInterval(() => {
  if (!document.hidden) void details.agentTest.inspect();
  void refresh();
}, 20000);
void boot();

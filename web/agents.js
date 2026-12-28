// @ts-check
// Settings page controller (/agents.html): sections for agents (#agent=, #connect-agent, #wake-agent=,
// owner diagnostics at #receiving), shared instructions (#instructions) and Workspace (#access).
import { onSignedOut } from './shared/api-client.js';
import { disableControls, profileIcon } from './settings/settings-content.js';
import { state, api, isOwner, dateText, setError } from './settings/settings-session.js';
import { AgentDirectory, readReceiving } from './settings/receiving-status.js';
import { AgentMailbox } from './settings/agent-mailbox.js';
import { badge, resetPreferences } from './settings/settings-preferences.js';
import { AgentConnection } from './settings/agent-connection.js';
import { AgentDetails } from './settings/agent-details.js';
/** @typedef {import('./settings/settings-session.js').Agent} Agent */
import * as access from './settings/access.js';
import { forgetIdentityDrafts } from './chat/draft-store.js';
import { SharedInstructions } from './settings/shared-instructions.js';
import { WakeDialog } from './settings/wake-dialog.js';
import { $, wireSkipLink } from './shared/dom.js';
import { watchPage, wireAppViewport } from './shared/pwa.js';
import { wireSubmitShortcut } from './shared/submit-shortcut.js';
wireAppViewport();
wireSubmitShortcut();
onSignedOut(handleError);
const reload = () => refresh({ force: true });
const shared = new SharedInstructions({
  setBusy,
  handleError,
  renderSettingsView,
  onSaved: reload,
});
const wakeDialog = new WakeDialog({
  root: $('dialog#wake-dialog'),
  api,
  isOwner,
  getReceiving: (id) => state.agents.find((agent) => agent.id === id),
  onChange: reload,
  formatDate: dateText,
});
access.init(() => {
  const id = state.me?.id;
  showSignedOut();
  forgetIdentityDrafts(id);
});

/** @param {Agent} agent */
const notify = (agent) => void wakeDialog.open(agent);
const connection = new AgentConnection({
  setBusy,
  refresh: reload,
  handleError,
  openAgent: (agent) => details.openAgent(agent),
  test: () => details.agentTest,
  notify,
});
const details = new AgentDetails({
  refresh: reload,
  renderAgents,
  notify,
  keys: access.showAgentKeys,
  mailbox: (agent) => openMailbox(agent, true),
  connect: (agent, mode) => connection.openConnection(agent, mode),
});
const directory = new AgentDirectory({
  openAgent: (agent) => details.openAgent(agent),
  openMailbox,
});
const mailbox = new AgentMailbox({
  api,
  avatar: profileIcon,
  onBack(id, fromDetails) {
    $('#agents-section').hidden = false;
    const agent = state.agents.find((item) => item.id === id);
    if (agent && fromDetails) {
      details.openAgent(agent);
      $('#agent-mailbox').focus();
    } else {
      const row = $(`[data-mailbox-agent="${CSS.escape(id)}"]`);
      (row ?? $('#receiving:not([hidden]) [aria-pressed="true"]') ?? $('#add-agent')).focus();
    }
  },
});
/** @param {Agent} agent */
function openMailbox(agent, fromDetails = false) {
  $('#agents-section').hidden = true;
  mailbox.open(agent, fromDetails);
}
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
  showCapacity([]);
  access.reset();
  directory.filter = 'all';
  mailbox.reset();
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

function renderAgents() {
  directory.render();
  if ($('dialog#connect-dialog').open) connection.updateSetupProgress();
  details.updateAgentDetail();
}
/** @param {boolean} value */
function setBusy(value) {
  state.mutationBusy = value;
  disableControls(
    '#new-agent-icons button, #connect-close, #add-agent, #create-agent, #agent-name, #close-invitation, #setup-host, #setup-agent, #setup-replace, #setup-test, #cancel-agent',
    value,
  );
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
/** @param {string[]} [channels] */
function showCapacity(channels = []) {
  const warning = $('#channel-capacity');
  warning.hidden = !channels.length;
  warning.textContent = warning.hidden
    ? ''
    : `At the 32-member limit for ${channels.join(', ')}. Connecting a new agent can stop new posts there. You can still use direct messages or a custom channel.`;
}
/** @param {() => boolean} current */
async function refreshAgents(current) {
  try {
    const snapshot = await readReceiving();
    if (!current() || !snapshot) return false;
    state.agents = snapshot.items;
    showCapacity(snapshot.full_channels);
    state.observedAt = snapshot.observedAt || Date.now();
    state.statusLoaded = true;
    if (paused() && directory.expanded) {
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
/** @param {() => boolean} current */
async function loadAgents(current) {
  if (!isOwner()) return true;
  const first = !state.observedAt;
  const loaded = await refreshAgents(current);
  // Resolve a saved link on the first successful snapshot, including after a retry.
  if (first && loaded && current()) await openSettingsLink();
  return loaded;
}
/** @param {() => boolean} current */
async function loadInstructions(current) {
  const skill = await shared.latest();
  if (!current()) return;
  const first = !shared.current;
  shared.display(skill);
  if (
    first &&
    shared.editing &&
    !location.hash &&
    !mailbox.agent &&
    !document.querySelector('dialog[open]')
  )
    location.hash = 'instructions';
}
/** Render each section as soon as its request finishes. @param {() => boolean} current */
async function loadPage(current) {
  const [skill, agents] = await Promise.allSettled([
    loadInstructions(current),
    loadAgents(current),
  ]);
  if (!current()) return;
  if (agents.status === 'rejected') throw agents.reason;
  if (skill.status === 'rejected') throw skill.reason;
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
/** @param {boolean} force */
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
  const showDiagnostics = directory.expanded;
  const delay = showDiagnostics ? 15000 : 20000;
  retryDelay =
    showDiagnostics && !state.statusLoaded ? Math.min((retryDelay || delay) * 2, 300000) : 0;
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
};
/** @returns {keyof typeof views} */
function settingsView() {
  if (location.hash === '#access') return 'access';
  return isOwner() && location.hash !== '#instructions' ? 'agents' : 'instructions';
}
/** @param {keyof typeof views} view */
function selectSection(view) {
  $('#agents-tab').hidden = !isOwner();
  for (const [name, [section, tab]] of Object.entries(views)) {
    $('#' + section).hidden = name !== view;
    if (name === view) $('#' + tab).setAttribute('aria-current', 'page');
    else $('#' + tab).removeAttribute('aria-current');
  }
  if (mailbox.agent) $('#agents-section').hidden = true;
}
function renderSettingsView(navigate = false) {
  if (navigate && mailbox.agent) mailbox.reset();
  const view = settingsView(),
    [panelId] = views[view],
    panel = $('#' + panelId),
    changed = directory.showDiagnostics(),
    entering = navigate && (panel.hidden || changed);
  selectSection(view);
  // Only a section change moves the reader. A link to an agent’s keys can then focus that row.
  if (entering) {
    window.scrollTo(0, 0);
    panel.focus({ preventScroll: true });
  }
  if (state.me) access.show(view);
}
/** @param {string | null} id */
function findAgent(id) {
  const agent = state.agents.find((item) => item.id === id);
  if (!agent) setError('This agent is not available in your workspace.');
  return agent;
}
/** @param {string | null} id */
function openAgentLink(id) {
  if (location.hash === '#connect-agent') return connection.openConnection();
  if (location.hash === '#first-agent')
    return connection.openConnection(state.agents.length === 1 ? state.agents[0] : null);
  if (!id || details.detailAgent?.id === id) return;
  const agent = findAgent(id);
  if (agent) details.openAgent(agent);
}
async function openSettingsLink() {
  if (!state.me || (isOwner() && !state.observedAt)) return;
  if ($('dialog#agent-dialog').open && settingsView() !== 'agents')
    $('dialog#agent-dialog').close();
  const params = new URLSearchParams(location.hash.slice(1));
  if (isOwner()) openAgentLink(params.get('agent'));
  await consumeWakeLink(params);
}
/** @param {URLSearchParams} params */
async function consumeWakeLink(params) {
  const id = params.get('wake-agent');
  if (!id) return;
  if (!isOwner()) {
    setError('Only the owner can configure wake-ups.');
    return;
  }
  const agent = findAgent(id);
  if (!agent) return;
  params.delete('wake-agent');
  history.replaceState(null, '', location.pathname + (params.size ? '#' + params : ''));
  if (agent.connection_state !== 'connected') {
    setError(`${agent.name} isn’t connected yet. Connect it, then set up automatic notifications.`);
    return;
  }
  await wakeDialog.open(agent);
}

wireSkipLink();
window.addEventListener('hashchange', () => {
  renderSettingsView(true);
  void openSettingsLink();
  if (directory.expanded || retryDelay) void refresh();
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
    $('#loading').hidden = true;
    $('#load-error').hidden = true;
    $('#workspace').hidden = false;
    renderSettingsView();
    if (!isOwner()) void openSettingsLink();
    await reload();
  } catch (error) {
    if (epoch === state.epoch) showSignedOut(error.status === 401 ? '' : error.message);
  }
}
$('#agents-tab').addEventListener('click', () => {
  // A second click on the current tab does not fire hashchange.
  if (mailbox.agent && location.hash === '#agents') renderSettingsView(true);
});
$('#retry-refresh').addEventListener('click', () => {
  setError();
  void reload();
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
    if (state.statusLoaded && directory.expanded) {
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
  if (state.me && state.errorScope !== 'action')
    setError('You’re offline. Reconnect to save changes.', 'refresh');
});
void boot();

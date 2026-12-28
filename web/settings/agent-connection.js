// @ts-check
// Own the private invitation only while its connection dialog is open.
import { rejected } from '../shared/api-client.js';
import { createIconPicker, copyField } from './settings-content.js';
import {
  clearInvitationPrompt,
  renderInvitationPrompt,
  renderHostPicker,
  renderAgentOptions,
  showConnectionPath,
  wireConnectionCopies,
} from './agent-setup.js';
import {
  connectionPath,
  initialSetupHost,
  notificationChoice,
  rememberHost,
  rememberNotifications,
} from './agent-hosts.js';
import { invitationWatch } from './invitation-watch.js';
import { setupNotifications } from './setup-notifications.js';
import {
  readNewAgentGuidance,
  renderOnboardingChecklist,
  resetNewAgentFields,
  syncNewAgentOptions,
} from './onboarding-checklist.js';
import { $ } from '../shared/dom.js';
import { setError, state, api, isOwner } from './settings-session.js';
/** @typedef {import('./settings-session.js').Agent} Agent */
/** @typedef {{ principal: { id: string, name: string, active: number }, pairing: { url: string, expires_at: string } }} Invitation */
export class AgentConnection {
  dialog = $('dialog#connect-dialog');
  host = $('select#setup-host');
  select = $('select#setup-agent');
  get path() {
    return connectionPath(this.host.value, location).path;
  }
  /** @type {Invitation|null} */ invitation = null;
  /** @type {Set<string>|null} */ connectionBaseline = null;
  setupId = '';
  retryId = '';
  /** @param {{setBusy:(busy:boolean)=>void, refresh:()=>Promise<void>, handleError:(error:import('../shared/api-client.js').ApiError)=>void,
   * test:()=>import('./agent-test.js').AgentTest, openAgent:(agent:Agent)=>void, notify:(agent:Agent)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    renderHostPicker();
    this.wireHost();
    this.wireSelection();
    this.wireInvitation();
    this.notifications = setupNotifications(
      () => this.updateSetupProgress(),
      actions.notify,
      () => actions.test().target,
    );
    wireConnectionCopies();
  }
  invitations = invitationWatch({
    api,
    onStatus: ({ principal_id, status }, pending) => {
      this.retryId = '';
      if (pending && this.invitation) {
        $('#setup-notice').textContent = '';
        return;
      }
      const changed = this.setupId !== principal_id;
      this.setupId = principal_id;
      if (!pending) this.clearInvitation();
      $('#new-agent-form').hidden = true;
      if (changed || !pending || state.mutationBusy) {
        setError();
        $('#setup-notice').textContent =
          pending || status === 'approved' ? '' : 'This invitation has expired or been replaced.';
        if (!state.mutationBusy) void this.actions.refresh();
      }
    },
    onFailure: (error) => {
      if (error.status === 401) return this.actions.handleError(error);
      if (error.status === 404) {
        this.invitations.remember('');
        $('#setup-notice').textContent =
          'Invitation unconfirmed. Retry with the same name to finish setup.';
        return;
      }
      $('#setup-notice').textContent = 'Connection interrupted. Checking again automatically…';
    },
  });
  newAgentIcon = createIconPicker({
    container: $('#new-agent-icons'),
    name: $('input#agent-name'),
    newAgent: true,
  });
  reset() {
    this.notifications.reset();
    this.invitations.remember('');
    this.dialog.close();
    this.clearSelection();
    $('textarea#setup-instructions').value = '';
  }
  clearSelection() {
    this.clearInvitation();
    this.setupId = this.retryId = '';
    this.connectionBaseline = null;
  }
  /** @param {Invitation} invitation */
  showPrompt(invitation) {
    const automatic = renderInvitationPrompt(invitation);
    rememberNotifications(invitation.principal.id, this.host.value, automatic);
    this.notifications.expect(automatic ? invitation.principal.id : '');
  }
  wireInvitation() {
    $('#open-invitation').addEventListener('click', () => {
      if (this.invitation) rememberNotifications(this.invitation.principal.id, '', false);
    });
    $('#add-agent').addEventListener('click', () => this.openConnection());
    $('#new-invitation').addEventListener('click', () => {
      // Switching to the terminal path should not also show the URL setup.
      if (!this.invitation) {
        this.invitations.remember('');
        this.setupId = '';
      }
      this.selectHost('terminal');
      $(this.invitation ? '#copy-invitation' : '#agent-name').focus();
    });
    $('#cancel-agent').addEventListener('click', () => {
      $('#new-agent-form').hidden = true;
      if (this.path === 'cli') this.host.value = '';
      this.updateSetupProgress();
      $('#connect-title').focus();
    });
    $('#new-agent-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void this.invite();
    });
    $('#close-invitation').addEventListener('click', () => {
      this.clearInvitation();
      this.updateSetupProgress();
    });
    $('#copy-invitation').addEventListener('click', () => {
      const invitation = this.invitation;
      if (!invitation) return;
      if (new Date(invitation.pairing.expires_at).getTime() <= Date.now()) {
        $('#invitation-feedback').textContent =
          'This invitation has expired. Create a fresh one from the agent card.';
        return;
      }
      // Copying the original prompt after previewing manual setup restores its choice.
      this.showPrompt(invitation);
      void copyField($('textarea#invitation-packet'), $('#invitation-feedback'), {
        copied: `Copied for ${invitation.principal.name}.`,
        fallback: 'Select and copy the private prompt below.',
        current: () => this.invitation === invitation,
      });
    });
  }
  /** @param {string} value */
  selectHost(value) {
    this.host.value = value;
    this.host.dispatchEvent(new Event('change'));
  }
  wireHost() {
    this.dialog.addEventListener('cancel', (event) => {
      if (state.mutationBusy) event.preventDefault();
    });
    $('#connect-close').addEventListener('click', () => this.dialog.close());
    this.dialog.addEventListener('close', () => {
      if (this.dialog.open) return;
      if (this.actions.test().inSetup) this.actions.test().setAgent(null);
      this.clearSelection();
      this.invitations.stop();
      if (['#connect-agent', '#first-agent'].includes(location.hash))
        history.replaceState(null, '', location.pathname);
    });
    $('#host-picker').addEventListener('click', (event) => {
      if (!(event.target instanceof Element) || state.mutationBusy) return;
      const option = event.target.closest('button')?.dataset.host;
      if (!option) return;
      this.selectHost(option);
      if (!$('#new-agent-form').hidden) $('input#agent-name').focus();
      else this.host.focus();
    });
    this.host.addEventListener('change', () => {
      const cli = this.path === 'cli';
      rememberHost(this.setupId, this.host.value);
      if (this.invitation && !cli) clearInvitationPrompt();
      syncNewAgentOptions(this.host.value);
      $('#new-agent-form').hidden = !cli || !!this.invitation || !!this.setupId;
      $('details#advanced-connections').open = cli;
      $('#mcp-copy-result').textContent = $('#setup-copy-result').textContent = '';
      if (this.invitation && cli) this.showPrompt(this.invitation);
      this.updateSetupProgress();
      if (!this.host.value) $('#connect-title').focus();
    });
    for (const id of ['#agent-auto-wake', '#agent-with-mcp'])
      $(id).addEventListener('change', () => {
        if (this.invitation) this.showPrompt(this.invitation);
      });
  }
  wireSelection() {
    $('#setup-replace').addEventListener('click', () => {
      if (state.statusLoaded && !state.mutationBusy) this.inviteExisting(this.selectedAgent());
    });
    $('#setup-test').addEventListener('click', () => this.viewSelectedAgent(true));
    $('#setup-manage').addEventListener('click', () => this.viewSelectedAgent());
    this.select.addEventListener('change', () => {
      const selected = this.select.value;
      if (this.setupId !== selected) {
        this.clearInvitation();
        this.invitations.remember('');
        this.retryId = '';
        this.setupId = selected;
        $('#setup-notice').textContent = '';
      }
      this.updateSetupProgress();
    });
    $('#setup-refresh').addEventListener('click', () => {
      void this.invitations.check();
      void this.actions.refresh();
    });
    $('#setup-notifications').addEventListener('click', () => {
      const agent = this.selectedAgent();
      if (agent) this.actions.notify(agent);
    });
  }
  selectedAgent() {
    return state.agents.find((item) => item.id === this.select.value);
  }
  viewSelectedAgent(test = false) {
    const agent = this.selectedAgent();
    if (!agent || !isOwner() || state.mutationBusy) return;
    if (test && (!state.statusLoaded || agent.connection_state !== 'connected')) return;
    if (test) {
      // A second host can finish joining during confirmation. Pin this selection.
      this.setupId = agent.id;
      this.actions.test().beginSetup(agent);
      return;
    }
    this.dialog.close();
    this.actions.openAgent(agent);
  }
  clearInvitation() {
    this.invitation = null;
    clearInvitationPrompt();
  }
  /** @param {string} name */
  nameTaken = (name) =>
    state.agents.some(
      (existing) =>
        !existing.archived_at &&
        existing.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
  /**
   * A new agent's invitation, or a fresh one for an existing agent; a disabled agent's replaces
   * its pending invitation.
   * @param {Agent | null} agent @param {string} name
   */
  pairingRequest = (agent, name) =>
    agent
      ? { principal_id: agent.id, ...(agent.active ? {} : { replace_pending: true }) }
      : { name, avatar: this.newAgentIcon.value, ...readNewAgentGuidance() };
  /** The agent's name, or the new name unless an agent already has it. @param {Agent | null} agent */
  invitationName(agent) {
    const name = agent?.name || $('input#agent-name').value.trim();
    if (!name || agent || !this.nameTaken(name)) return name;
    setError(
      'An agent with that name already exists. Use its invitation button, or choose a different name.',
    );
    return '';
  }
  /** @param {any} error @param {string} requestId */
  async recoverInvitation(error, requestId) {
    if (rejected(error) && error.code !== 'invitation_already_created') {
      this.invitations.remember('');
      return this.actions.handleError(error);
    }
    this.retryId = requestId;
    if (error.status === 401 || error.code === 'identity_changed')
      return this.actions.handleError(error);
    $('#setup-notice').textContent = 'Checking whether the invitation was created…';
    await this.invitations.check();
  }
  /** @param {Agent | null | undefined} agent */
  inviteExisting(agent) {
    if (!agent) return;
    if (this.path !== 'cli') {
      const previous = initialSetupHost(agent, false);
      this.host.value = connectionPath(previous, location).path === 'cli' ? previous : 'terminal';
    }
    $('input#agent-auto-wake').checked = notificationChoice(agent.id) !== 'manual';
    void this.invite(agent);
  }
  /** @param {Agent | null} agent */
  async invite(agent = null) {
    if (!isOwner() || state.mutationBusy) return;
    const name = this.invitationName(agent);
    if (!name) return;
    const epoch = state.epoch,
      current = () => epoch === state.epoch;
    this.actions.setBusy(true);
    setError();
    this.clearInvitation();
    $('#setup-notice').textContent = '';
    const request_id = this.retryId || crypto.randomUUID();
    this.invitations.remember(request_id);
    this.retryId = '';
    try {
      const result = await api('/pairings', {
        method: 'POST',
        data: { ...this.pairingRequest(agent, name), request_id },
      });
      if (!current()) return;
      this.setupId = result.principal.id;
      rememberHost(result.principal.id, this.host.value);
      this.showPrompt(result);
      this.invitation = result;
      this.invitations.schedule();
      $('#new-agent-form').hidden = true;
      resetNewAgentFields();
      this.newAgentIcon.set();
      $('#copy-invitation').focus();
    } catch (error) {
      if (!current()) return;
      await this.recoverInvitation(error, request_id);
    } finally {
      if (current()) {
        this.actions.setBusy(false);
        void this.actions.refresh();
      }
    }
  }
  setupSelection() {
    renderAgentOptions(this.select);
    // An explicit selection or invitation always wins over agents joining in another tab.
    const baseline = this.connectionBaseline;
    const added =
      baseline && !this.setupId && !this.invitations.active() && this.path === 'mcp'
        ? state.agents.filter(
            (agent) => !baseline.has(agent.id) && agent.connection_state === 'connected',
          )
        : [];
    const detected = added.length === 1 ? added[0].id : '';
    rememberHost(detected, this.host.value);
    this.select.value = this.setupId || detected;
    return this.selectedAgent();
  }
  /** @param {Agent | undefined} agent */
  setupState(agent) {
    const connection = state.statusLoaded ? agent?.connection_state : null;
    const connected = connection === 'connected' && !this.invitation?.principal.active,
      invited = connection === 'invited';
    return {
      detected: !this.setupId,
      profileId: this.setupProfile(agent, connected),
      selected: !!agent,
      returning: location.hash === '#first-agent' && state.agents.length > 1,
      connected,
      invited,
      hasPacket: !$('#invitation').hidden,
      canReplace: invited || connection === 'not_connected',
    };
  }
  /** @param {Agent | undefined} agent @param {boolean} connected */
  setupProfile(agent, connected) {
    // Only a previously inactive identity becoming connected proves first access.
    const packet = this.invitation?.principal;
    if (!agent) return packet?.id ?? '';
    if (connected && packet?.active === 0 && packet.id === agent.id) this.clearInvitation();
    return agent.connection_state === 'disabled' ? '' : agent.id;
  }
  updateSetupProgress() {
    const agent = this.setupSelection();
    const setup = this.setupState(agent);
    this.actions.test().refreshSetup(agent, state.statusLoaded);
    $('#new-invitation').textContent = this.invitation
      ? 'Return to setup prompt'
      : 'Create command-line invitation';
    const host = this.host.value;
    const mode = showConnectionPath(setup);
    renderOnboardingChecklist(agent, {
      host,
      connected: setup.connected,
      mode,
      starting: setup.connected && this.notifications.starting(setup.profileId),
      newDevice: !!this.invitation?.principal.active,
      invited: !!this.invitation,
    });
  }
  /** @param {Agent | null} [agent] @param {'stdio'|'invite'} [mode] */
  openConnection(agent = null, mode) {
    if (!isOwner()) return;
    this.clearInvitation();
    $('#new-agent-form').hidden = true;
    resetNewAgentFields();
    $('input#agent-with-mcp').checked = false;
    this.connectionBaseline = state.statusLoaded
      ? new Set(state.agents.map((item) => item.id))
      : null;
    this.setupId = agent?.id || '';
    $('input#agent-auto-wake').checked = notificationChoice(this.setupId) !== 'manual';
    this.notifications.reset();
    this.retryId = '';
    $('#setup-notice').textContent = '';
    this.newAgentIcon.set();
    const returning = location.hash === '#first-agent';
    if (returning) this.invitations.resume();
    const initialHost = initialSetupHost(agent, returning);
    this.host.value = initialHost;
    syncNewAgentOptions(initialHost);
    $('#mcp-copy-result').textContent = '';
    $('#setup-copy-result').textContent = '';
    $('details#advanced-connections').open = false;
    $('details#setup-preview').open = false;
    $('details#other-hosts').open = false;
    $('details#setup-details').open = false;
    this.updateSetupProgress();
    if (!this.dialog.open) this.dialog.showModal();
    else $('#connect-title').focus();
    this.dialog.scrollTop = 0;
    void this.invitations.check();
    if (mode === 'stdio') {
      this.selectHost('stdio');
      this.host.focus();
    } else if (mode === 'invite') this.inviteExisting(agent);
  }
}

// @ts-check
// Own the private invitation only while its connection dialog is open.
import { rejected } from '../shared/api-client.js';
import { createIconPicker, copyField } from './settings-content.js';
import { connectionPath, showConnectionPath, wireConnectionCopies } from './agent-setup.js';
import { invitationWatch } from './invitation-watch.js';
import { invitationHandoff, setupInstructions } from './agent-handoff.js';
import {
  readNewAgentGuidance,
  renderOnboardingChecklist,
  resetNewAgentFields,
  syncNewAgentOptions,
} from './onboarding-checklist.js';
import { $ } from '../shared/dom.js';
import {
  activity,
  agentsByName,
  setError,
  state,
  api,
  isOwner,
  dateText,
  agentStatus,
} from './settings-session.js';
/** @typedef {import('./settings-session.js').Agent} Agent */
/** @typedef {{ principal: { id: string, name: string, active: number }, pairing: { url: string, expires_at: string } }} Invitation */
export class AgentConnection {
  /** @type {Invitation|null} */ invitation = null;
  /** @type {Set<string>|null} */ connectionBaseline = null;
  setupId = '';
  retryId = '';
  /** @param {{setBusy:(busy:boolean)=>void, refresh:()=>Promise<void>, handleError:(error:import('../shared/api-client.js').ApiError)=>void,
   * openAgent:(agent:Agent,test:boolean)=>void, notify:(agent:Agent)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    this.wireHost();
    this.wireSelection();
    this.wireInvitation();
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
        $('#setup-notice').textContent = pending
          ? 'Invitation created. If you lost the link, replace it here for the same agent.'
          : status === 'approved'
            ? 'Invitation accepted.'
            : 'This invitation has expired or been replaced.';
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
    this.invitations.remember('');
    $('dialog#connect-dialog').close();
    this.clearSelection();
    $('textarea#setup-instructions').value = '';
  }
  clearSelection() {
    this.clearInvitation();
    this.setupId = this.retryId = '';
    this.connectionBaseline = null;
  }
  wireInvitation() {
    $('#add-agent').addEventListener('click', () => this.openConnection());
    $('#new-invitation').addEventListener('click', () => {
      // Switching to the terminal path should not also show the URL setup.
      const host = $('select#setup-host');
      host.value = 'terminal';
      if (!this.invitation) {
        this.invitations.remember('');
        this.setupId = '';
      }
      host.dispatchEvent(new Event('change'));
      $(this.invitation ? '#copy-invitation' : '#agent-name').focus();
    });
    $('#cancel-agent').addEventListener('click', () => {
      $('#new-agent-form').hidden = true;
      const host = $('select#setup-host');
      if (connectionPath(host.value, location).path === 'cli') host.value = '';
      this.updateSetupProgress();
      host.focus();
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
      void copyField($('textarea#invitation-packet'), $('#invitation-feedback'), {
        copied: `Copied for ${invitation.principal.name}.`,
        fallback: 'Select and copy the private prompt below.',
        current: () => this.invitation === invitation,
      });
    });
  }
  wireHost() {
    $('#connect-dialog').addEventListener('cancel', (event) => {
      if (state.mutationBusy) event.preventDefault();
    });
    $('#connect-close').addEventListener('click', () => $('dialog#connect-dialog').close());
    $('#connect-dialog').addEventListener('close', () => {
      if ($('dialog#connect-dialog').open) return;
      this.clearSelection();
      this.invitations.stop();
      if (['#connect-agent', '#first-agent'].includes(location.hash))
        history.replaceState(null, '', location.pathname);
    });
    $('#host-picker').addEventListener('click', (event) => {
      if (!(event.target instanceof Element) || state.mutationBusy) return;
      const option = event.target.closest('button')?.dataset.host;
      if (!option) return;
      const host = $('select#setup-host');
      host.value = option;
      host.dispatchEvent(new Event('change'));
      if (!$('#new-agent-form').hidden) $('input#agent-name').focus();
      else host.focus();
    });
    $('#setup-host').addEventListener('change', () => {
      const host = $('select#setup-host'),
        cli = connectionPath(host.value, location).path === 'cli';
      if (this.invitation && !cli) this.clearPrompt();
      syncNewAgentOptions(host.value);
      $('#new-agent-form').hidden = !cli || !!this.invitation || !!this.setupId;
      $('details#advanced-connections').open = cli;
      $('#mcp-copy-result').textContent = $('#setup-copy-result').textContent = '';
      if (this.invitation && cli) this.renderInvitation(this.invitation);
      this.updateSetupProgress();
    });
    for (const id of ['#agent-auto-wake', '#agent-with-mcp'])
      $(id).addEventListener('change', () => {
        if (this.invitation) this.renderInvitation(this.invitation);
      });
  }
  wireSelection() {
    $('#setup-replace').addEventListener('click', () => {
      const agent = this.selectedAgent();
      if (!agent || !state.statusLoaded || state.mutationBusy) return;
      const host = $('select#setup-host');
      if (connectionPath(host.value, location).path !== 'cli') host.value = 'terminal';
      void this.invite(agent);
    });
    $('#setup-test').addEventListener('click', () => this.viewSelectedAgent(true));
    $('#setup-manage').addEventListener('click', () => this.viewSelectedAgent());
    $('#setup-agent').addEventListener('change', () => {
      const selected = $('select#setup-agent').value;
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
    return state.agents.find((item) => item.id === $('select#setup-agent').value);
  }
  viewSelectedAgent(test = false) {
    const agent = this.selectedAgent();
    if (!agent || !isOwner() || state.mutationBusy) return;
    if (test && (!state.statusLoaded || agent.connection_state !== 'connected')) return;
    $('dialog#connect-dialog').close();
    this.actions.openAgent(agent, test);
  }
  clearInvitation() {
    this.invitation = null;
    this.clearPrompt();
  }
  clearPrompt() {
    $('#invitation').hidden = true;
    $('#open-invitation').removeAttribute('href');
    $('details#private-instructions').open = false;
    $('textarea#invitation-packet').value = '';
    $('#invitation-feedback').textContent = '';
  }
  /** @param {Invitation} invitation */
  renderInvitation(invitation) {
    const { id, name } = invitation.principal;
    const host = $('select#setup-host').value;
    const autoWake = $('input#agent-auto-wake').checked;
    const includeMcp = $('input#agent-with-mcp').checked;
    const { href, prompt } = invitationHandoff(
      invitation.pairing.url,
      { host, id, autoWake, includeMcp },
      location.origin,
    );
    $('#invitation').hidden = false;
    $('a#open-invitation').href = href;
    $('#invitation-feedback').textContent = '';
    $('#invitation-title').textContent = `Set up ${name}`;
    $('#invitation-expiry').textContent =
      `Single use · Expires ${dateText(invitation.pairing.expires_at)}`;
    $('textarea#invitation-packet').value = prompt;
  }
  /** @param {string} name */
  nameTaken = (name) =>
    state.agents.some(
      (existing) => existing.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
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
    $('#setup-notice').textContent = 'Checking whether the invitation was created…';
    await this.invitations.check();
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
      this.renderInvitation(result);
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
  /** @param {Agent | undefined} agent */
  setupStatus(agent) {
    if (!agent) {
      if (this.invitation) return 'Waiting for connection';
      return state.agents.length ? '' : 'Waiting for approval';
    }
    if (!state.statusLoaded) return 'Status unavailable. Check progress to retry.';
    if (agent.connection_state === 'disabled') return 'Agent disabled';
    if (this.invitation?.principal.active) return 'Waiting for the new device';
    if (agent.connection_state !== 'connected') return 'Waiting for connection';
    return 'Access granted · ' + activity(agent);
  }
  setupSelection() {
    const select = $('select#setup-agent');
    select.replaceChildren(
      new Option('Choose an agent', ''),
      ...agentsByName().map((agent) => new Option(agent.name, agent.id)),
    );
    // An explicit selection or invitation always wins over agents joining in another tab.
    const baseline = this.connectionBaseline;
    const added =
      baseline &&
      !this.setupId &&
      !this.invitations.active() &&
      connectionPath($('select#setup-host').value, location).path === 'mcp'
        ? state.agents.filter(
            (agent) => !baseline.has(agent.id) && agent.connection_state === 'connected',
          )
        : [];
    select.value = this.setupId || (added.length === 1 ? added[0].id : '');
    return this.selectedAgent();
  }
  /** @param {Agent | undefined} agent */
  setupHelp(agent) {
    if (!agent || !state.statusLoaded) return '';
    if (agent.connection_state === 'invited' && !this.invitation)
      return 'Use the invitation you already shared. Replacing it invalidates the previous link.';
    return agentStatus(agent).help;
  }
  /** @param {Agent | undefined} agent */
  setupState(agent) {
    const connection = state.statusLoaded ? agent?.connection_state : null;
    const connected = connection === 'connected' && !this.invitation?.principal.active,
      invited = connection === 'invited';
    return {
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
    $('#setup-status').textContent = this.setupStatus(agent);
    $('#new-invitation').textContent = this.invitation
      ? 'Return to setup prompt'
      : 'Create command-line invitation';
    const host = $('select#setup-host').value;
    const mode = showConnectionPath(setup);
    $('#setup-mode').textContent = this.setupHelp(agent);
    renderOnboardingChecklist(agent, {
      host,
      statusLoaded: state.statusLoaded,
      hasPacket: setup.hasPacket,
    });
    const field = $('textarea#setup-instructions');
    const text = setupInstructions(location.origin, mode, { id: setup.profileId, host });
    if (field.value !== text) {
      field.value = text;
      $('#setup-copy-result').textContent = '';
    }
  }
  /** @param {Agent | null} [agent] */
  openConnection(agent = null) {
    if (!isOwner()) return;
    this.clearInvitation();
    $('#new-agent-form').hidden = true;
    resetNewAgentFields();
    $('input#agent-with-mcp').checked = false;
    syncNewAgentOptions('');
    this.connectionBaseline = state.statusLoaded
      ? new Set(state.agents.map((item) => item.id))
      : null;
    this.setupId = agent?.id || '';
    this.retryId = '';
    $('#setup-notice').textContent = '';
    this.newAgentIcon.set();
    const returning = location.hash === '#first-agent';
    if (returning) this.invitations.resume();
    $('select#setup-host').value = agent && !returning ? 'mcp' : '';
    $('#mcp-copy-result').textContent = '';
    $('#setup-copy-result').textContent = '';
    $('details#advanced-connections').open = false;
    $('details#setup-preview').open = false;
    this.updateSetupProgress();
    const dialog = $('dialog#connect-dialog');
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    void this.invitations.check();
  }
}

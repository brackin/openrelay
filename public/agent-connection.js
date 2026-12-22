// @ts-check
// Own the private invitation only while its connection dialog is open.
import { rejected } from './api-client.js';
import { createIconPicker, copyField } from './settings-content.js';
import { connectionPath, localMcp, showConnectionPath } from './agent-setup.js';
import { invitationWatch } from './invitation-watch.js';
import { invitationHandoff, setupInstructions } from './agent-handoff.js';
import { $ } from './dom.js';
import {
  activity,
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
  /** @param {{setBusy:(busy:boolean)=>void, refresh:()=>Promise<void>, handleError:(error:import('./api-client.js').ApiError)=>void,
   * openAgent:(agent:Agent,test:boolean)=>void, notify:(agent:Agent)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    this.wireHost();
    this.wireSelection();
    this.wireInvitation();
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
    this.clearInvitation();
    $('textarea#setup-instructions').value = '';
    this.setupId = this.retryId = '';
    this.connectionBaseline = null;
  }
  wireInvitation() {
    $('#add-agent').addEventListener('click', () => this.openConnection());
    $('#new-invitation').addEventListener('click', () => {
      $('#new-agent-form').hidden = false;
      $('input#agent-name').focus();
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
        copied: `Copied. Paste it into ${invitation.principal.name}.`,
      });
    });
    $('#copy-local').addEventListener('click', () => {
      const input = $('textarea#local-config');
      const value = input.value;
      if (value)
        void copyField(input, $('#local-result'), {
          copied: 'Copied',
          current: () => input.value === value,
        });
    });
    $('input#mcp-url').value = location.origin + '/mcp';
    $('#copy-mcp').addEventListener(
      'click',
      () =>
        void copyField($('input#mcp-url'), $('#mcp-copy-result'), {
          copied:
            'Connection address copied. Add it in your app, then choose its identity when you approve access.',
          fallback: 'Select and copy the connection address above.',
        }),
    );
  }
  wireHost() {
    $('#connect-dialog').addEventListener('cancel', (event) => {
      if (state.mutationBusy) event.preventDefault();
    });
    $('#connect-close').addEventListener('click', () => $('dialog#connect-dialog').close());
    $('#connect-dialog').addEventListener('close', () => {
      this.clearInvitation();
      $('#new-agent-form').hidden = true;
      $('input#agent-name').value = '';
      this.invitations.stop();
      this.setupId = this.retryId = '';
      this.connectionBaseline = null;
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
      $('#new-agent-form').hidden = !cli || !!this.invitation || !!this.setupId;
      $('details#advanced-connections').open = !!this.invitation;
      $('#mcp-copy-result').textContent = $('#setup-copy-result').textContent = '';
      if (this.invitation) this.renderInvitation(this.invitation);
      this.updateSetupProgress();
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
    $('#copy-setup').addEventListener(
      'click',
      () =>
        void copyField($('textarea#setup-instructions'), $('#setup-copy-result'), {
          copied: 'Copied. Send these instructions to your connected agent.',
        }),
    );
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
    const { href, prompt } = invitationHandoff(invitation.pairing.url, host, id);
    $('#invitation').hidden = false;
    $('a#open-invitation').href = href;
    $('#invitation-feedback').textContent = '';
    $('#invitation-title').textContent = `Connect ${name}`;
    $('#invitation-description').textContent =
      `Paste the instructions into ${name}, or run the install command in its terminal. Keep this link private.`;
    $('#invitation-expiry').textContent =
      `Expires ${dateText(invitation.pairing.expires_at)}. The private link is kept only in this open page.`;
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
      : { name, avatar: this.newAgentIcon.value };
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
      $('input#agent-name').value = '';
      this.newAgentIcon.set();
      $('#invitation').scrollIntoView({ behavior: 'auto', block: 'nearest' });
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
  /** @param {Agent} agent */
  setupStatus(agent) {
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
      ...state.agents.map((agent) => new Option(agent.name, agent.id)),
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
  /** @param {boolean} connected @param {Agent | undefined} agent */
  clearClaimedInvitation(connected, agent) {
    const packet = this.invitation?.principal;
    if (connected && packet?.active === 0 && packet.id === agent?.id) this.clearInvitation();
  }
  /** @param {Agent | undefined} agent */
  selectedProfile(agent) {
    return agent?.connection_state === 'disabled'
      ? ''
      : (agent?.id ?? this.invitation?.principal.id ?? '');
  }
  updateSetupProgress() {
    const agent = this.setupSelection();
    $('#setup-status').textContent = agent
      ? this.setupStatus(agent)
      : state.agents.length
        ? 'Select the agent you want to verify.'
        : 'New agents appear here.';
    const connection = state.statusLoaded ? agent?.connection_state : null;
    const connected = connection === 'connected' && !this.invitation?.principal.active,
      invited = connection === 'invited';
    // An existing connected agent can have an additional, unused invitation.
    // Only a previously inactive identity becoming connected proves first access.
    this.clearClaimedInvitation(connected, agent);
    showConnectionPath({
      profileId: this.selectedProfile(agent),
      selected: !!agent,
      returning: location.hash === '#first-agent' && state.agents.length > 1,
      connected,
      invited,
      hasPacket: !!this.invitation,
      canReplace: invited || connection === 'not_connected',
    });
    $('#setup-mode').textContent = this.setupHelp(agent);
    this.renderSetupInstructions(this.selectedProfile(agent));
  }
  /** @param {string} id */
  renderSetupInstructions(id) {
    const host = $('select#setup-host').value;
    const mode = !host
      ? 'resume'
      : localMcp(host)
        ? 'local'
        : connectionPath(host, location).path === 'cli'
          ? 'cli'
          : 'remote';
    const field = $('textarea#setup-instructions');
    const text = setupInstructions(location.origin, mode, id);
    if (field.value !== text) {
      field.value = text;
      $('#setup-copy-result').textContent = '';
    }
  }
  /** @param {Agent | null} [agent] */
  openConnection(agent = null) {
    if (!isOwner()) return;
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

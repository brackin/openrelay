// @ts-check
// Each profile edit and update request belongs to the agent selected when it began.
import { unauthorized } from '../shared/api-client.js';
import { profileIcon, createIconPicker, copyField, say } from './settings-content.js';
import { firstAgentChoice } from './first-agent.js';
import { AgentInstructions } from './agent-instructions.js';
import { AgentTest } from './agent-test.js';
import { ago } from '../shared/time.js';
import { $, returnFocus } from '../shared/dom.js';
import { state, api, isOwner, dateText, agentStatus, setError } from './settings-session.js';
/** @typedef {import('./settings-session.js').Agent} Agent */
/** A semantic version as /status reports it. @param {unknown} version @returns {version is string} */
const isRelease = (version) =>
  typeof version === 'string' &&
  version.length <= 100 &&
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version);

/** @param {Agent} agent */
function agentControlState(agent) {
  const archived = Boolean(agent.archived_at),
    connected = !archived && agent.connection_state === 'connected',
    disabled = archived || agent.connection_state === 'disabled',
    invited = !archived && agent.connection_state === 'invited';
  return {
    archived,
    connected,
    hidden: [
      ['agent-detail-wake', !connected],
      ['agent-detail-update', !connected],
      ['agent-reconnect', disabled],
      ['agent-detail-remove', !invited],
      ['agent-detail-disable', archived || (!agent.active && !disabled)],
      ['agent-detail-archive', invited],
      ['agent-local-mcp', disabled],
      ['agent-detail-invite', disabled],
    ],
  };
}

export class AgentDetails {
  /** @type {Agent|null} */ detailAgent = null;
  detailEpoch = 0;
  busy = false;
  updateRequest = 0;
  /** @type {string|null} */ updateVersion = null;
  /** @param {{refresh:()=>Promise<void>,renderAgents:()=>void,
   * connect:(agent?:Agent,mode?:'stdio'|'invite')=>void,keys:(agent:Agent)=>void,notify:(agent:Agent)=>void}} actions */
  constructor(actions) {
    this.actions = actions;
    this.wireProfile();
    this.wireActions();
    this.wireUpdate();
  }
  agentInstructions = new AgentInstructions(api);
  agentTest = new AgentTest({
    api,
    onChange: () => this.actions.refresh(),
    onReply: () => {
      if (state.me) firstAgentChoice(state.me.id, 'hidden');
    },
  });
  // Agent details: profile, enable or disable, and connection update instructions.
  detailError(message = '') {
    say($('#agent-detail-error'), message);
  }
  iconPicker = createIconPicker({
    container: $('#agent-icon-options'),
    upload: $('input#agent-icon-upload'),
    name: $('input#agent-profile-name'),
    onError: (msg) => this.detailError(msg),
    onChange: () => {
      $('#agent-profile-result').textContent = '';
    },
  });
  /** @param {boolean} value */
  detailBusy(value) {
    this.busy = value;
    for (const control of /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll(
        '#agent-profile-form input, #agent-profile-form button, #agent-detail-wake, #agent-detail-update, #agent-local-mcp, #agent-detail-invite, #agent-detail-disable, #agent-detail-archive, #agent-detail-remove, #agent-reconnect, #agent-keys',
      )
    ))
      control.disabled = value;
  }
  /** Runs one detail request while the dialog is busy. Closing or reopening the dialog drops its result, but the page still reports a failure. @param {(current: () => boolean) => Promise<void>} work */
  async detailTask(work) {
    const epoch = this.detailEpoch,
      identity = state.epoch,
      control = document.activeElement,
      current = () => epoch === this.detailEpoch;
    this.detailBusy(true);
    this.detailError();
    try {
      await work(current);
    } catch (error) {
      if (unauthorized(error)) return;
      if (current()) this.detailError(error.message);
      else if (identity === state.epoch) setError(error.message);
    } finally {
      if (current()) {
        this.detailBusy(false);
        returnFocus(control);
      }
    }
  }
  updateAgentDetail() {
    if (!this.detailAgent) return;
    const agent = state.agents.find((item) => item.id === this.detailAgent?.id);
    if (!agent) {
      $('dialog#agent-dialog').close();
      return;
    }
    this.detailAgent = agent;
    this.renderAgentFacts(agent);
    this.renderAgentControls(agent);
  }
  /** @param {Agent} agent */
  renderAgentFacts(agent) {
    const connected = agent.connection_state === 'connected',
      status = agentStatus(agent);
    $('#agent-detail-icon').replaceChildren(profileIcon(agent));
    $('#agent-detail-title').textContent = agent.name;
    $('#agent-detail-status').textContent =
      connected && state.statusLoaded ? 'Access granted · ' + status.label : status.label;
    $('#agent-detail-activity').textContent = status.help;
    for (const [id, date] of [
      ['agent-last-check', agent.last_checked_at],
      ['agent-last-sent', agent.last_sent_at],
    ]) {
      const cell = $('#' + id);
      cell.textContent = state.statusLoaded ? ago(date, state.observedAt) || 'Never' : '–';
      cell.title = date ? dateText(date) : '';
    }
    $('#agent-waiting').textContent = state.statusLoaded ? String(agent.pending_count ?? '–') : '–';
  }
  /** @param {Agent} agent */
  renderAgentControls(agent) {
    const { archived, connected, hidden } = agentControlState(agent);
    for (const [id, hide] of hidden) $('#' + id).hidden = Boolean(hide);
    $('#agent-reconnect').textContent = connected ? 'Connection options' : 'Reconnect';
    $('#agent-detail-id').textContent = `Agent ID: ${agent.id}`;
    $('#agent-detail-disable').textContent = agent.active ? 'Disable agent' : 'Enable agent';
    $('#agent-detail-archive').textContent = archived ? 'Restore agent' : 'Archive agent';
    if (!$('#agent-update').hidden)
      if (connected) this.renderConnectionUpdate();
      else this.resetConnectionUpdate();
    this.agentTest.setAgent(isOwner() && connected ? agent : null, state.statusLoaded);
  }
  /** Receiving status already includes the editable profile. Open without another directory request.
   * @param {Agent} agent */
  openAgent(agent, test = false) {
    if (!isOwner()) return;
    this.detailEpoch++;
    this.detailAgent = agent;
    this.agentInstructions.select(agent.id);
    this.resetConnectionUpdate();
    this.detailBusy(false);
    this.detailError();
    $('details#agent-advanced').open = false;
    $('details#agent-edit').open = false;
    $('#agent-profile-result').textContent = '';
    $('input#agent-profile-name').value = agent.name;
    this.iconPicker.set(agent.avatar);
    this.updateAgentDetail();
    const dialog = $('dialog#agent-dialog');
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    if (test) {
      $('.verify-track').hidden = false;
      this.agentTest.show();
      $('#test-title').focus();
    }
  }
  /** Closes the dialog unless the owner keeps unsaved instructions. Returns whether it closed. */
  close() {
    if (!this.agentInstructions.mayClose()) return false;
    $('dialog#agent-dialog').close();
    return true;
  }
  reset() {
    this.detailEpoch++;
    this.detailAgent = null;
    this.agentInstructions.select(null);
    this.agentTest.reset();
    this.resetConnectionUpdate();
    $('dialog#agent-dialog').close();
    $('#agent-detail-icon').replaceChildren();
  }
  /** @param {string} id @param {Partial<Agent>} patch */
  patchLocalAgent(id, patch) {
    state.agents = state.agents.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent));
    this.actions.renderAgents();
  }
  toggleAccess() {
    const principal = this.detailAgent;
    if (!principal || this.busy || !isOwner()) return;
    if (
      principal.active &&
      !confirm(
        `Disable ${principal.name} and revoke its access keys? Its conversation history is kept.`,
      )
    )
      return;
    void this.detailTask(async (current) => {
      await api(`/principals/${encodeURIComponent(principal.id)}`, {
        method: 'PATCH',
        data: { active: !principal.active },
      });
      if (!current()) return this.actions.refresh();
      this.patchLocalAgent(principal.id, {
        active: principal.active ? 0 : 1,
        connection_state: principal.active ? 'disabled' : 'not_connected',
      });
      await this.actions.refresh();
      if (!current()) return;
      this.updateAgentDetail();
      $('#agent-profile-result').textContent = principal.active
        ? 'Agent disabled. Its access keys were revoked.'
        : 'Agent enabled. Reconnect it using its existing identity.';
    });
  }
  toggleArchive() {
    const principal = this.detailAgent;
    if (!principal || this.busy || !isOwner()) return;
    const archiving = !principal.archived_at;
    if (
      archiving &&
      !confirm(
        `Archive ${principal.name}? Its keys will be revoked and it will be hidden from active lists. Past messages stay intact.`,
      )
    )
      return;
    void this.detailTask(async (current) => {
      const { principal: updated } = await api(`/principals/${encodeURIComponent(principal.id)}`, {
        method: 'PATCH',
        data: archiving ? { archived: true } : { archived: false, active: true },
      });
      if (!current()) return this.actions.refresh();
      this.patchLocalAgent(principal.id, {
        active: updated.active,
        archived_at: updated.archived_at ?? null,
        connection_state: archiving ? 'disabled' : 'not_connected',
      });
      if (archiving && !(/** @type {HTMLInputElement} */ ($('#show-archived')).checked))
        $('dialog#agent-dialog').close();
      else {
        this.updateAgentDetail();
        $('#agent-profile-result').textContent = archiving
          ? 'Agent archived. Past messages are kept.'
          : 'Agent restored. Reconnect it to resume access.';
      }
      await this.actions.refresh();
    });
  }
  removeUnused() {
    const principal = this.detailAgent;
    if (!principal || this.busy || !isOwner() || principal.connection_state !== 'invited') return;
    if (!confirm(`Cancel the unused invitation and remove ${principal.name}?`)) return;
    void this.detailTask(async (current) => {
      await api(`/agents/${encodeURIComponent(principal.id)}`, { method: 'DELETE' });
      try {
        localStorage.removeItem('openrelay-agent-host:' + principal.id);
      } catch {}
      state.agents = state.agents.filter((agent) => agent.id !== principal.id);
      this.actions.renderAgents();
      if (current()) $('dialog#agent-dialog').close();
      await this.actions.refresh();
    });
  }
  wireProfile() {
    $('#agent-profile-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const principal = this.detailAgent;
      if (!isOwner() || !principal || this.busy) return;
      const data = {
        name: $('input#agent-profile-name').value.trim(),
        avatar: this.iconPicker.value,
      };
      if (!data.name) {
        this.detailError('Enter an agent name.');
        return;
      }
      $('#agent-profile-result').textContent = '';
      void this.detailTask(async (current) => {
        await api(`/principals/${encodeURIComponent(principal.id)}`, { method: 'PATCH', data });
        if (state.refreshRequest || !current()) void this.actions.refresh();
        if (!current()) return;
        state.agents = state.agents.map((agent) =>
          agent.id === principal.id ? { ...agent, ...data } : agent,
        );
        this.actions.renderAgents();
        $('#agent-profile-result').textContent = 'Changes saved.';
      });
    });
    const on = (sel, fn) => $(sel).addEventListener('click', fn);
    on('#agent-detail-disable', () => this.toggleAccess());
    on('#agent-detail-archive', () => this.toggleArchive());
    on('#agent-detail-remove', () => this.removeUnused());
    on('#agent-detail-close', () => this.close());
    $('#agent-dialog').addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });
    $('#agent-dialog').addEventListener('close', () => {
      if ($('dialog#agent-dialog').open) return;
      const id = this.detailAgent?.id ?? '';
      returnFocus(document.querySelector(`#agent-list [data-agent-id="${CSS.escape(id)}"]`));
      if (new URLSearchParams(location.hash.slice(1)).get('agent') === id)
        history.replaceState(null, '', location.pathname);
      this.detailEpoch++;
      this.detailAgent = null;
      this.agentInstructions.select(null);
      $('.verify-track').hidden = true;
      this.agentTest.setAgent(null);
      $('form#agent-profile-form').reset();
      this.iconPicker.set(null);
      this.resetConnectionUpdate();
    });
  }
  /** @param {'stdio'|'invite'} [mode] */
  reconnect(mode) {
    if (this.detailAgent && isOwner() && this.close()) this.actions.connect(this.detailAgent, mode);
  }
  wireActions() {
    const on = (sel, fn) => $(sel).addEventListener('click', fn);
    on('#agent-reconnect', () => this.reconnect());
    on('#agent-local-mcp', () => this.reconnect('stdio'));
    on('#agent-detail-invite', () => this.reconnect('invite'));
    on('#agent-keys', () => {
      const agent = this.detailAgent;
      if (!agent || !isOwner() || !this.close()) return;
      this.actions.keys(agent);
      location.hash = 'access';
    });
    on('#agent-detail-wake', () => this.detailAgent && this.actions.notify(this.detailAgent));
    on('#agent-detail-skill', (e) => !this.close() && e.preventDefault());
    on('#test-customize', () => {
      this.agentTest.close();
      $('details#agent-instructions').open = true;
    });
    on('#test-another', () => this.close() && this.actions.connect());
  }
  wireUpdate() {
    $('#agent-detail-update').addEventListener('click', async () => {
      if (!isOwner() || !this.detailAgent || this.busy) return;
      if (!$('#agent-update').hidden) {
        this.resetConnectionUpdate();
        return;
      }
      const request = ++this.updateRequest,
        current = () => request === this.updateRequest;
      $('#agent-update').hidden = false;
      $('#agent-detail-update').setAttribute('aria-expanded', 'true');
      $('#agent-update-release').textContent = 'Checking the available release…';
      this.renderConnectionUpdate();
      try {
        const { version } = await api('/status');
        if (!current()) return;
        if (!isRelease(version)) throw new Error('Unavailable release');
        this.updateVersion = version;
        $('#agent-update-release').textContent = `Available from this workspace: ${version}`;
        this.renderConnectionUpdate();
      } catch (error) {
        if (current() && !unauthorized(error))
          $('#agent-update-release').textContent =
            'Available release could not be checked. You can still use the update guide.';
      }
    });
    $('#agent-update-method').addEventListener('change', () => {
      $('#agent-update-result').textContent = '';
      this.renderConnectionUpdate();
    });
    $('#agent-update-copy').addEventListener('click', () => {
      const request = this.updateRequest,
        input = $('textarea#agent-update-instructions');
      if (!isOwner() || !this.detailAgent || $('#agent-update').hidden || !input.value) return;
      void copyField(input, $('#agent-update-result'), {
        copied: 'Copied. Send these instructions to this agent in its existing app.',
        current: () => request === this.updateRequest,
      });
    });
  }
  // Every change of the open agent also resets this panel, so updateRequest alone fences it.
  resetConnectionUpdate() {
    this.updateRequest++;
    this.updateVersion = null;
    $('#agent-update').hidden = true;
    $('#agent-detail-update').setAttribute('aria-expanded', 'false');
    $('select#agent-update-method').value = 'mcp';
    $('textarea#agent-update-instructions').value = '';
    for (const id of ['agent-update-release', 'agent-update-detail', 'agent-update-result'])
      $('#' + id).textContent = '';
  }
  renderConnectionUpdate() {
    const agent = this.detailAgent;
    if (!agent || !isOwner()) return;
    const cli = $('select#agent-update-method').value === 'cli',
      origin = location.origin;
    const identity = `${JSON.stringify(agent.name)} (agent ID ${agent.id})`;
    const release = this.updateVersion
      ? `The saved instance offers CLI ${this.updateVersion}.`
      : 'Check the available release on the saved instance.';
    const shared = `Keep the same private identity, profile and receiving setup. Do not rejoin, create another agent, install another receiver or print credentials. Use the saved instance without a separate approval prompt when allowed. Respect host restrictions and disabled updates.`;
    const instructions = cli
      ? `Update the existing Relay command-line connection for ${identity} on ${origin}.\n\n${release} Use the exact executable and private profile your host runs. Run openrelay update --check, then openrelay update if allowed and needed. Skip any update already scheduled. ` +
        `A global package update does not replace a copied standalone client.\n\nIf that executable has no update command, follow ${origin}/references/installation.md#update-an-existing-client once for that installation type. ` +
        `${shared}\n\nAfterward verify that me still returns ${agent.id}, then check doctor and help for the new commands. ` +
        `Report the actual client version and any remaining limitation. No test messages are needed.`
      : `Refresh the existing Relay MCP connection for ${identity} at ${origin}/mcp.\n\nUse the host’s tool-metadata refresh control if available; ` +
        `a fresh chat may be required to discover updated tools. If this host has no refresh control, report that limitation. ` +
        `Do not create a second connection to work around it.\n\n${shared}\n\nCall get_context through the existing connection, confirm me.id is ${agent.id}, and inspect the actual tool catalog. ` +
        `Apply the current shared instructions and coordination.agent_instructions on every check. Server feature support alone does not prove this host has loaded the tools or can wake on new messages.`;
    $('#agent-update-detail').textContent = cli
      ? 'Installed CLI version is unknown until the agent checks its actual executable. Send these instructions to the existing agent.'
      : 'Refresh the tools on the existing connection in your app. Your agent identity and message notifications stay separate.';
    const output = $('textarea#agent-update-instructions');
    if (output.value !== instructions) output.value = instructions;
  }
}

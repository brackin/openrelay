// @ts-check
// The owner's choice is local. Only a fresh receiving snapshot can confirm it.
/** @import { Agent } from '../types.js' */
/** @import { WakeState } from './wake-status.js' */
import { $, setText } from '../shared/dom.js';
import { notificationChoice, rememberNotifications, supportsMcpEvents } from './agent-hosts.js';
import { notificationFix, setupInstructions } from './agent-handoff.js';
import { copyField } from './settings-content.js';

const cost = 'Each run may use your provider’s credit.';
const manual = 'Messages wait until you ask the agent to check.';

/** @param {'agent'|'remote'} kind */
function explainChoice(kind) {
  const box = $(`input#${kind}-auto-wake`);
  setText(
    $(kind === 'agent' ? '#auto-wake-option small' : '#remote-wake-option small'),
    box.checked ? cost : manual,
  );
}

/** @param {'setup'|'test'} step @param {() => void} manage */
function wireRepair(step, manage) {
  const button = $('#' + step + '-repair');
  const field = $(`textarea#${step}-fix`);
  button.addEventListener('click', () => {
    if (button.hidden) return;
    if (!field.value) return manage();
    void copyField(field, $('#' + step + '-copy-result'), {
      copied: 'Copied. Paste into the agent’s app to check notifications.',
      current: () => !button.hidden,
    });
  });
}

/** @param {() => void} render @param {(agent:Agent) => void} notify @param {() => Agent | null | undefined} target */
export function setupNotifications(render, notify, target) {
  const remote = $('input#remote-auto-wake');
  const selected = $('select#setup-agent');
  wireRepair('setup', () => $('#setup-notifications').click());
  wireRepair('test', () => {
    const agent = target();
    if (agent) notify(agent);
  });
  $('input#agent-auto-wake').addEventListener('change', () => explainChoice('agent'));
  remote.addEventListener('change', () => {
    if (!remote.checked) {
      rememberNotifications(selected.value, '', false);
      expect('');
    }
    render();
  });
  $('#copy-setup').addEventListener('click', () => {
    if ($('#remote-wake-option').hidden) return;
    rememberNotifications(selected.value, $('select#setup-host').value, remote.checked);
    expect(remote.checked ? selected.value : '');
    render();
  });

  // Give a newly installed receiver a minute to connect. Returning to an
  // existing connection or getting a test reply should show the facts now.
  let pending = '',
    timer = 0;
  /** @param {string} id */
  function expect(id) {
    clearTimeout(timer);
    timer = 0;
    pending = id;
  }
  /** @param {string} id */
  function starting(id) {
    if (!id || pending !== id || ['manual', 'muse'].includes(notificationChoice(id))) return false;
    if (!timer)
      timer = window.setTimeout(() => {
        expect('');
        render();
      }, 60000);
    return true;
  }
  $('dialog#connect-dialog').addEventListener('close', () => expect(''));
  function reset() {
    expect('');
    remote.dataset.agent = '';
    explainChoice('agent');
  }
  return { expect, starting, reset };
}

/** @param {'setup'|'test'} step @param {Agent | null | undefined} agent @param {WakeState} wake */
export function showRepair(step, agent, wake) {
  const field = $(`textarea#${step}-fix`);
  const button = $('#' + step + '-repair');
  const host = agent && wake === 'waiting' ? notificationChoice(agent.id) : '';
  // A local timer opens no connection to Relay, even when it works.
  const schedule =
    host === 'muse'
      ? 'Relay can’t verify the local schedule. Check the 5-second wake hook in Muse.'
      : '';
  const text = agent && !schedule ? notificationFix(location.origin, agent.id, host) : '';
  if (text !== field.value) {
    field.value = text;
    $('#' + step + '-copy-result').textContent = '';
  }
  $('#' + step + '-fix-preview').hidden = !text;
  button.hidden = !text && wake !== 'attention';
  setText(button, text && agent ? 'Copy fix for ' + agent.name : 'Fix notifications');
  return { repair: !button.hidden, schedule };
}

/** @param {string} id @param {string} host @param {boolean} visible */
function remoteOption(id, host, visible) {
  const checkbox = $('input#remote-auto-wake');
  $('#remote-wake-option').hidden = !visible || !supportsMcpEvents(host);
  if ($('#remote-wake-option').hidden) return false;
  if (checkbox.dataset.agent !== id) {
    checkbox.dataset.agent = id;
    checkbox.checked = notificationChoice(id) !== 'manual';
  }
  explainChoice('remote');
  return checkbox.checked;
}

/** @param {Agent | undefined} agent @param {string} mode */
function needsInstructions(agent, mode) {
  return !!agent && (mode === 'remote' || !agent.last_context_at);
}

/** @param {Agent | undefined} agent @param {WakeState} wake
 * @param {{host:string, mode:Parameters<typeof setupInstructions>[1], starting:boolean}} setup */
export function setupActions(agent, wake, { host, mode, starting }) {
  const id = agent?.id ?? '';
  const autoWake = remoteOption(id, host, !!agent && wake === 'waiting');
  const { repair, schedule } = showRepair('setup', starting ? null : agent, wake);
  const copy = $('#copy-setup');
  copy.hidden = repair || !needsInstructions(agent, mode);
  $('#setup-test').className = repair || !copy.hidden ? 'text-button' : 'button primary small';
  const field = $('textarea#setup-instructions');
  const text = setupInstructions(location.origin, mode, { id, host, autoWake });
  if (field.value !== text) {
    field.value = text;
    $('#setup-copy-result').textContent = '';
  }
  return { repair, schedule };
}

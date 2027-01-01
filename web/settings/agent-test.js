// @ts-check
// One explicit test per agent. Reuse the same send key until the server confirms
// the DM. Only the selected test can update the dialog. No background sends.
import { $, setText, returnFocus } from '../shared/dom.js';
import { confirmedText } from '../messages/send-receipt.js';
import { showRepair } from './setup-notifications.js';
import { agentWake } from './wake-status.js';
import { rejected, unauthorized } from '../shared/api-client.js';
import { testMessage as message, testInstructions } from './agent-handoff.js';
import { copyField } from './settings-content.js';

function createTestPrompt() {
  const copy = $('button#test-copy');
  const prompt = $('textarea#test-instructions');
  const feedback = $('#test-copy-result');
  function clearPrompt() {
    copy.hidden = $('#test-prompt').hidden = true;
    prompt.value = feedback.textContent = '';
  }
  copy.addEventListener('click', () => {
    if (!prompt.value) return;
    void copyField(prompt, feedback, {
      copied: 'Copied. Paste into the agent’s app.',
      fallback: 'Select and copy the test prompt below.',
      current: () => !copy.hidden,
      onFallback: () => {
        $('#test-prompt').hidden = false;
      },
    });
  });
  /** @param {{agent:string,owner:string,message?:string}} ids @param {string} wake @param {string} result */
  function show({ agent, owner, message }, wake, result) {
    const manual = wake === 'waiting' || wake === 'attention';
    if (!manual || !message || !['delivered', 'cleared'].includes(result)) return clearPrompt();
    const text = testInstructions(location.origin, { agent, owner, message });
    if (text !== prompt.value) prompt.value = text;
    copy.hidden = !text;
  }
  return { show, clear: clearPrompt };
}

/** @param {string} title @param {string} detail */
function status(title, detail) {
  setText($('#test-title'), title);
  setText($('#test-status'), detail);
}

/** @import { Agent, MessageReceipts, TopicStatus } from '../types.js' */
/** @import { Api, ApiError } from '../shared/api-client.js' */

// A DM has two participants. Match the author to the exact root, even when
// the host replies before acknowledging or posts an unrelated message.
/** @param {Api} api @param {string} id @param {Required<Attempt>} attempt */
async function readStatus(api, id, attempt) {
  const root = encodeURIComponent(attempt.message);
  /** @type {[MessageReceipts,{items:TopicStatus[]}]} */
  const [receipt, topics] = await Promise.all([
    api('/messages/' + root + '/receipts'),
    api('/threads/' + encodeURIComponent(attempt.thread) + '/topics/status?message_ids=' + root),
  ]);
  const recipient = receipt.recipients.find((item) => item.recipient_id === id);
  const topic = topics.items.find((item) => item.id === attempt.message);
  if (!recipient || !topic) throw new Error('Missing test status');
  if (topic.reply_participant_ids.includes(id)) return 'answered';
  if (topic.closed_at) return 'closed';
  if (recipient.acked_at) return 'cleared';
  return recipient.read_at ? 'retrieved' : 'delivered';
}

/** @type {Record<string,[string,string]>} */
const progress = {
  closed: ['Test closed', 'The conversation closed without a reply.'],
  cleared: [
    'Acknowledged',
    'No reply yet. The agent cleared this delivery. Ask it to reply to this test.',
  ],
  retrieved: ['Message retrieved', 'The agent’s app fetched this message. Waiting for a reply.'],
};

const pickup = {
  waiting:
    'To get a reply, paste the test prompt into the agent’s app. It checks just this message.',
  attention:
    'A notification failed or stalled. Paste the test prompt in the app to check this message manually.',
  unknown:
    'Notification status is unavailable. Check the agent’s app before trying a manual reply.',
  connected:
    'Automatic notifications are configured. If pickup takes too long, check that the agent host is running.',
};

/**
 * @typedef {Agent} Target
 * @typedef {{key: string, message?: string, thread?: string}} Attempt
 */
export class AgentTest {
  /** @type {Target | null} */ target = null;
  /** @type {Map<string, Attempt>} */ attempts = new Map();
  /** @type {Set<Attempt>} */ sending = new Set();
  owner = '';
  view = 0;
  timer = 0;
  fastUntil = 0;
  previous = '';
  prompt = createTestPrompt();
  toggle = $('button#agent-test');
  panel = $('#agent-test-panel');
  send = $('button#test-send');
  check = $('button#test-refresh');
  open = $('a#test-open');
  cancel = $('button#test-cancel');
  optionsPanel = $('details#test-options');

  get inSetup() {
    return this.panel.parentElement === $('#setup-finish');
  }

  // The same test, consent and retry state live inside the current dialog.
  /** @param {Target} agent */
  beginSetup(agent) {
    this.setAgent(agent);
    $('#setup-finish').append(this.panel);
    setText($('#connect-title'), agent.name);
    this.show();
    $('#test-title').focus();
  }

  /** @param {{api: import('../shared/api-client.js').Api, onChange: () => void, onReply: () => void}} options */
  constructor(options) {
    this.options = options;
    this.toggle.addEventListener('click', () => {
      if (!this.panel.hidden) return this.close();
      this.show();
      this.panel.scrollIntoView({ block: 'nearest' });
    });
    this.cancel.addEventListener('click', () => {
      const trigger = this.inSetup ? $('#setup-test') : this.toggle;
      this.close();
      trigger.focus();
    });
    $('#test-new').addEventListener('click', () => {
      this.show(true);
      $('#test-title').focus();
    });
    this.send.addEventListener('click', () => void this.sendTest());
    this.check.addEventListener('click', () => void this.inspect());
  }
  get storageKey() {
    return 'openrelay-agent-tests:' + this.owner;
  }
  persist() {
    try {
      sessionStorage.setItem(this.storageKey, JSON.stringify([...this.attempts]));
    } catch {
      // In-memory retries still reuse the key while this page is open.
    }
  }
  /** @param {string} id */
  start(id) {
    this.owner = id;
    try {
      for (const [agent, attempt] of JSON.parse(sessionStorage.getItem(this.storageKey) || '[]'))
        if (typeof agent === 'string' && typeof attempt?.key === 'string')
          this.attempts.set(agent, attempt);
    } catch {
      // Unavailable tab storage must not prevent opening Settings.
    }
  }

  close() {
    clearTimeout(this.timer);
    this.view++;
    this.panel.hidden = true;
    this.prompt.clear();
    if (this.inSetup) {
      $('.agent-overview').append(this.panel);
      setText($('#connect-title'), 'Check the connection');
    }
    this.toggle.setAttribute('aria-expanded', 'false');
    this.open.removeAttribute('href');
    status('', '');
  }
  // Only a test of this exact connected identity may survive a refresh.
  /** @param {Target | undefined} agent @param {boolean} available */
  refreshSetup(agent, available) {
    if (!this.inSetup) return;
    const same = agent && agent.id === this.target?.id && agent.connection_state === 'connected';
    this.setAgent(same ? agent : null, available);
    if (same) setText($('#connect-title'), agent.name);
  }
  /** @param {Target | null} agent */
  setAgent(agent, available = true) {
    if (
      this.target?.id !== agent?.id ||
      (agent && !available && !this.attempts.get(agent.id)?.message)
    )
      this.close();
    this.target = agent;
    this.refreshReply(available);
    this.toggle.hidden = !agent || !available;
  }
  reset() {
    this.setAgent(null);
    this.owner = '';
    this.attempts.clear();
    this.sending.clear();
  }

  /** @param {boolean} available */
  refreshReply(available) {
    if (this.panel.hidden || this.previous !== 'answered') return;
    this.replyStatus(available && this.target ? agentWake(this.target).state : 'unknown');
  }
  /** @param {import('./wake-status.js').WakeState} wake */
  replyStatus(wake) {
    const { target, panel, open } = this;
    if (!target) return;
    const { repair, schedule } = showRepair('test', target, wake);
    panel.classList.toggle('needs-attention', repair);
    panel.classList.toggle('uncertain', wake === 'unknown');
    open.className = repair ? 'text-button' : 'button primary small';
    open.textContent = 'Open chat with ' + target.name;
    const help = {
      waiting: repair
        ? 'Automatic notifications haven’t started. For now, ask ' +
          target.name +
          ' to check Relay after you send a message.'
        : target.name + ' checks Relay when you ask in the app.',
      connected: 'Notified automatically while the app is running.',
      attention: 'Automatic notifications need attention. New messages may be missed.',
      unknown: 'Can’t check automatic notifications right now.',
    };
    status(this.inSetup ? target.name + ' replied' : 'Reply received', schedule || help[wake]);
  }
  /** @param {boolean} value */
  answered(value) {
    this.panel.classList.toggle('answered', value);
    $('#test-customize').hidden = $('#test-another').hidden = !value;
    if (value) return;
    this.panel.classList.remove('needs-attention', 'uncertain');
    showRepair('test', null, 'unknown');
    this.open.textContent = 'Open conversation';
    this.open.className = 'text-button';
  }
  /** @param {Awaited<ReturnType<typeof readStatus>>} result */
  showResult(result) {
    const { target, owner, attempts, prompt } = this;
    if (!target) return;
    const wake = agentWake(target).state;
    if (result === 'answered') {
      this.replyStatus(wake);
    } else if (result === 'delivered') status('Delivered to inbox', pickup[wake]);
    else status(...progress[result]);
    prompt.show(
      { agent: target.id, owner, message: attempts.get(target.id)?.message },
      wake,
      result,
    );

    if (result !== this.previous && result !== 'delivered') this.options.onChange();
    this.previous = result;
    this.answered(result === 'answered');
    if (result === 'answered') this.openReply(target);
    this.check.hidden = result === 'answered' || result === 'closed';
    returnFocus($('#test-title'));
  }
  /** @param {Target} target */
  openReply(target) {
    this.options.onReply();
    const { open } = this;
    const params = new URLSearchParams(open.hash.slice(1));
    params.set('replyFrom', target.id);
    if (this.inSetup) params.set('firstRequest', '1');
    open.hash = params.toString();
    this.optionsPanel.open = false;
  }

  // Observe only the visible test. Settings takes over after the initial burst.
  /** @param {Attempt|undefined} attempt @returns {attempt is Required<Attempt>} */
  canInspect(attempt) {
    return (
      !!attempt?.message &&
      !!attempt.thread &&
      !this.panel.hidden &&
      !this.check.disabled &&
      !this.check.hidden
    );
  }
  async inspect() {
    const { target, check, view } = this;
    if (!target) return;
    const attempt = this.attempts.get(target.id);
    if (!this.canInspect(attempt)) return;
    clearTimeout(this.timer);
    check.disabled = true;
    try {
      const result = await readStatus(this.options.api, target.id, attempt);
      if (view === this.view) this.showResult(result);
    } catch (error) {
      if (view !== this.view || unauthorized(error)) return;
      this.prompt.clear();
      status('Status unavailable', 'The message was sent. Checking again automatically.');
    } finally {
      if (view === this.view) {
        check.disabled = false;
        this.schedule(view);
      }
    }
  }
  /** @param {number} view */
  schedule(view) {
    if (this.check.hidden || Date.now() >= this.fastUntil) return;
    this.timer = window.setTimeout(() => {
      if (!document.hidden && view === this.view) void this.inspect();
    }, 3000);
  }

  /** @param {string} name @param {Attempt|undefined} attempt */
  confirmSend(name, attempt) {
    const { check, open, sending, send, cancel } = this;
    check.hidden = open.hidden = true;
    if (attempt && sending.has(attempt)) {
      status('Sending…', 'Waiting for confirmation.');
      send.hidden = true;
      cancel.textContent = 'Close';
      return;
    }
    const retry = attempt && !attempt.message;
    cancel.textContent = 'Cancel';
    send.textContent = retry ? 'Retry same DM' : 'Send test DM';
    $('#test-message').hidden = !!retry;
    if (retry) status('Send unconfirmed', 'Retry the original request to avoid a duplicate.');
    else
      status(
        'Send a test DM to ' + name + '?',
        'This stays in history and is visible to people in this workspace. Your provider may charge for a reply.',
      );
  }

  show(another = false) {
    const { target, panel, send, open, check, cancel } = this;
    if (!target) return;
    const attempt = this.attempts.get(target.id);
    this.view++;
    clearTimeout(this.timer);
    this.prompt.clear();
    this.previous = '';
    this.answered(false);
    panel.hidden = cancel.hidden = false;
    this.optionsPanel.open = false;
    this.optionsPanel.hidden = true;
    $('#test-message').hidden = true;
    $('#test-message').textContent = message;
    this.toggle.setAttribute('aria-expanded', String(!this.inSetup));
    open.hidden = send.disabled = check.disabled = send.hidden = false;
    if (another || !attempt?.message || !attempt.thread)
      return this.confirmSend(target.name, attempt);
    this.fastUntil = Date.now() + 45000;
    open.href = '/#' + new URLSearchParams({ thread: attempt.thread, message: attempt.message });
    this.optionsPanel.hidden = check.hidden = false;
    send.hidden = true;
    cancel.textContent = 'Done';
    if (this.inSetup) cancel.hidden = true;
    status('Test sent', 'Checking delivery…');
    void this.inspect();
  }

  async sendTest() {
    const { target, send, attempts, sending } = this;
    if (!target || send.disabled || send.hidden || this.panel.hidden) return;
    const id = target.id;
    const previous = attempts.get(id);
    const attempt = previous && !previous.message ? previous : { key: crypto.randomUUID() };
    attempts.set(id, attempt);
    sending.add(attempt);
    this.persist();
    send.disabled = true;
    returnFocus($('#test-title'));
    send.textContent = 'Sending…';
    try {
      await this.post(id, attempt).finally(() => sending.delete(attempt));
    } catch (error) {
      this.sendFailed(error, id, attempt);
    }
  }
  /** @param {ApiError} error @param {string} id @param {Attempt} attempt */
  sendFailed(error, id, attempt) {
    const { attempts } = this;
    if (attempts.get(id) !== attempt) return;
    if (rejected(error)) attempts.delete(id);
    this.persist();
    if (this.panel.hidden || this.target?.id !== id || unauthorized(error)) return;
    this.show();
    if (rejected(error)) status('Couldn’t send the test', error.message);
  }
  /** @param {string} id @param {Attempt} attempt */
  async post(id, attempt) {
    const result = await this.options.api('/messages', {
      method: 'POST',
      key: attempt.key,
      data: { to: [id], type: 'text', content: message },
    });
    if (this.attempts.get(id) !== attempt) return;
    const saved = confirmedText(result.message, {
      sender: this.owner,
      key: attempt.key,
      content: message,
    });
    attempt.message = saved.id;
    attempt.thread = saved.thread_id;
    this.persist();
    if (!this.panel.hidden && this.target?.id === id) this.show();
    this.options.onChange();
  }
}

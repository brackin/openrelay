// @ts-check
// One explicit test per agent. Reuse the same send key until the server confirms
// the DM. Only the selected test can update the dialog. No background sends.
import { $ } from '../shared/dom.js';
import { confirmedText } from '../messages/send-receipt.js';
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
  $('#test-title').textContent = title;
  $('#test-status').textContent = detail;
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
  answered: ['Reply received', 'The agent replied directly to your test.'],
  closed: ['Test closed', 'The conversation closed without a reply.'],
  cleared: [
    'Acknowledged',
    'The delivery was cleared without a reply so far. Ask the agent to reply directly to the test.',
  ],
  retrieved: ['Message retrieved', 'The agent’s app fetched this message. Waiting for a reply.'],
};

const pickup = {
  waiting:
    'For a manual check, paste the test prompt into the agent’s app. It can check this DM without opening the rest of its inbox.',
  attention:
    'A notification failed or stalled. Use the test prompt for a manual check, or choose Done to review Message notifications.',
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

  /** @param {{api: import('../shared/api-client.js').Api, onChange: () => void, onReply: () => void}} options */
  constructor(options) {
    this.options = options;
    this.toggle.addEventListener('click', () => {
      if (!this.panel.hidden) return this.close();
      this.show();
      this.panel.scrollIntoView({ block: 'nearest' });
    });
    this.cancel.addEventListener('click', () => {
      this.close();
      this.toggle.focus();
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
    $('.verify-track').hidden = true;
    this.toggle.setAttribute('aria-expanded', 'false');
    this.open.removeAttribute('href');
    status('', '');
  }
  /** @param {Target | null} agent */
  setAgent(agent, available = true) {
    if (
      this.target?.id !== agent?.id ||
      (agent && !available && !this.attempts.get(agent.id)?.message)
    )
      this.close();
    this.target = agent;
    this.toggle.hidden = !agent || !available;
  }
  reset() {
    this.setAgent(null);
    this.owner = '';
    this.attempts.clear();
    this.sending.clear();
  }

  /** @param {boolean} value */
  answered(value) {
    this.panel.classList.toggle('answered', value);
    $('#test-customize').hidden = $('#test-another').hidden = !value;
    this.open.textContent = value ? 'Open reply' : 'Open conversation';
    this.open.className = value ? 'button primary small' : 'text-button';
  }
  /** @param {Awaited<ReturnType<typeof readStatus>>} result */
  showResult(result) {
    const { target, owner, attempts, prompt, open } = this;
    if (!target) return;
    const wake = agentWake(target).state;
    if (result === 'delivered') status('Delivered to inbox', pickup[wake]);
    else status(...progress[result]);
    prompt.show(
      { agent: target.id, owner, message: attempts.get(target.id)?.message },
      wake,
      result,
    );

    if (result !== this.previous && result !== 'delivered') this.options.onChange();
    this.previous = result;
    this.answered(result === 'answered');
    if (result === 'answered') {
      this.options.onReply();
      const params = new URLSearchParams(open.hash.slice(1));
      params.set('replyFrom', target.id);
      open.hash = params.toString();
    }
    this.check.hidden = result === 'answered' || result === 'closed';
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
    if (retry) status('Send unconfirmed', 'Retry the original request to avoid a duplicate.');
    else
      status(
        'Send a test DM to ' + name + '?',
        '“' +
          message +
          '” This stays in history, visible to people in this workspace. Your provider may charge for a reply.',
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
    panel.hidden = false;
    this.toggle.setAttribute('aria-expanded', 'true');
    open.hidden = send.disabled = check.disabled = send.hidden = false;
    send.className = 'button primary small';
    if (another || !attempt?.message || !attempt.thread)
      return this.confirmSend(target.name, attempt);
    this.fastUntil = Date.now() + 45000;
    open.href = '/#' + new URLSearchParams({ thread: attempt.thread, message: attempt.message });
    check.hidden = false;
    send.className = 'text-button';
    send.textContent = 'New test';
    cancel.textContent = 'Done';
    status('Test sent', 'Checking delivery…');
    void this.inspect();
  }

  async sendTest() {
    const { target, send, open, attempts, sending } = this;
    if (!target || send.disabled || send.hidden || this.panel.hidden) return;
    if (!open.hidden) return this.show(true);
    const id = target.id;
    const previous = attempts.get(id);
    const attempt = previous && !previous.message ? previous : { key: crypto.randomUUID() };
    attempts.set(id, attempt);
    sending.add(attempt);
    this.persist();
    send.disabled = true;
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

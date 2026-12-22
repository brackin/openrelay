// @ts-check
// One explicit test per agent. Reuse the same send key until the server confirms
// the DM. Only the selected test can update the dialog. No background sends.
import { $ } from './dom.js';
import { agentWake } from './wake-status.js';
import { rejected, unauthorized } from './api-client.js';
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
    const value = prompt.value;
    if (!value) return;
    const current = () => value === prompt.value && !copy.hidden;
    void copyField(prompt, feedback, {
      copied: 'Copied. Paste into the agent’s app.',
      fallback: 'Select and copy the test prompt below.',
      current,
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

// A DM has two participants. Match the author to the exact root, even when
// the host replies before acknowledging or posts an unrelated message.
async function readStatus(api, id, attempt) {
  const root = encodeURIComponent(attempt.message);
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
 * @typedef {{id: string, name: string}} Target
 * @typedef {{key: string, message?: string, thread?: string}} Attempt
 * @param {{api: import('./api-client.js').Api, onChange: () => void, onReply: () => void}} options
 */
export function createAgentTest({ api, onChange, onReply }) {
  const toggle = $('button#agent-test'),
    panel = $('#agent-test-panel'),
    send = $('button#test-send'),
    check = $('button#test-refresh'),
    open = $('a#test-open'),
    cancel = $('button#test-cancel');
  /** @type {Set<Attempt>} */ const sending = new Set();
  /** @type {Target | null} */ let target = null;
  /** @type {Map<string, Attempt>} */ const attempts = new Map();
  const prompt = createTestPrompt();
  let owner = '';
  let storageKey = '',
    view = 0;
  function persist() {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify([...attempts]));
    } catch {
      // In-memory retries still reuse the key while this page is open.
    }
  }
  /** @param {string} id */
  function start(id) {
    owner = id;
    storageKey = 'openrelay-agent-tests:' + id;
    try {
      for (const [agent, attempt] of JSON.parse(sessionStorage.getItem(storageKey) || '[]'))
        if (typeof agent === 'string' && typeof attempt?.key === 'string')
          attempts.set(agent, attempt);
    } catch {
      // Unavailable tab storage must not prevent opening Settings.
    }
  }
  let timer = 0,
    fastUntil = 0;
  let previous = '';
  function close() {
    clearTimeout(timer);
    view++;
    panel.hidden = true;
    prompt.clear();
    $('.verify-track').hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    open.removeAttribute('href');
    status('', '');
  }
  /** @param {Target | null} agent */
  function setAgent(agent, available = true) {
    if (target?.id !== agent?.id) close();
    target = agent;
    toggle.hidden = !agent || !available;
    if (!available && target && !attempts.get(target.id)?.message) close();
  }
  function reset() {
    setAgent(null);
    owner = '';
    attempts.clear();
    sending.clear();
    storageKey = '';
  }
  /** @param {Awaited<ReturnType<typeof readStatus>>} result @param {number} current */
  function showResult(result, current) {
    if (!target) return;
    const wake = agentWake(target).state;
    if (result === 'delivered') status('Delivered to inbox', pickup[wake]);
    else status(...progress[result]);
    prompt.show(
      { agent: target.id, owner, message: attempts.get(target.id)?.message },
      wake,
      result,
    );
    if (result !== previous && result !== 'delivered') onChange();
    previous = result;
    if (result === 'answered') {
      onReply();
      const link = new URL(open.href);
      const params = new URLSearchParams(link.hash.slice(1));
      params.set('replyFrom', target.id);
      open.hash = params.toString();
      open.textContent = 'Open reply';
      open.className = 'button primary small';
    }
    panel.classList.toggle('answered', result === 'answered');
    $('#test-customize').hidden = result !== 'answered';
    $('#test-another').hidden = result !== 'answered';
    check.hidden = result === 'answered' || result === 'closed';
    schedule(current);
  }
  /** @param {number} current */
  function schedule(current) {
    // Observe only the open test briefly, then rely on Settings' regular refresh.
    if (!check.hidden && Date.now() < fastUntil)
      timer = window.setTimeout(() => {
        if (!document.hidden && view === current) void inspect();
      }, 3000);
  }
  const canInspect = () => !panel.hidden && !check.disabled && !check.hidden;
  // Observe an open test only. This never loads bodies or changes receipts.
  async function inspect() {
    if (!target || !canInspect()) return;
    const id = target.id,
      attempt = attempts.get(id);
    if (!attempt) return;
    const current = view;
    clearTimeout(timer);
    check.disabled = true;
    try {
      const result = await readStatus(api, id, attempt);
      if (current !== view) return;
      showResult(result, current);
    } catch (error) {
      if (view !== current) return;
      prompt.clear();
      if (!unauthorized(error)) {
        status('Status unavailable', 'The message was sent. Checking again automatically.');
        schedule(current);
      }
    } finally {
      if (view === current) check.disabled = false;
    }
  }
  function confirmSend(name, attempt) {
    check.hidden = open.hidden = true;
    if (sending.has(attempt)) {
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
  function show(another = false) {
    if (!target) return;
    const attempt = attempts.get(target.id);
    view++;
    panel.hidden = false;
    prompt.clear();
    previous = '';
    open.textContent = 'Open conversation';
    open.className = 'text-button';
    send.className = 'button primary small';
    panel.classList.remove('answered');
    $('#test-customize').hidden = true;
    $('#test-another').hidden = true;
    toggle.setAttribute('aria-expanded', 'true');
    open.hidden = send.disabled = false;
    check.disabled = false;
    send.hidden = false;
    clearTimeout(timer);
    if (attempt?.message && attempt.thread && !another) {
      fastUntil = Date.now() + 45000;
      open.href = '/#' + new URLSearchParams({ thread: attempt.thread, message: attempt.message });
      check.hidden = false;
      send.className = 'text-button';
      send.textContent = 'New test';
      cancel.textContent = 'Done';
      status('Test sent', 'Checking delivery…');
      void inspect();
      return;
    }
    confirmSend(target.name, attempt);
  }
  function sendFailed(error, id, attempt) {
    if (attempts.get(id) !== attempt) return;
    sending.delete(attempt);
    if (rejected(error)) attempts.delete(id);
    persist();
    if (panel.hidden || target?.id !== id || unauthorized(error)) return;
    show();
    if (rejected(error)) status('Couldn’t send the test', error.message);
  }
  async function post(id, attempt) {
    const result = await api('/messages', {
      method: 'POST',
      key: attempt.key,
      data: { to: [id], type: 'text', content: message },
    });
    if (attempts.get(id) !== attempt) return;
    if (!result.message?.id || !result.message.thread_id) throw new Error('Missing message ID');
    attempt.message = result.message.id;
    attempt.thread = result.message.thread_id;
    persist();
    if (!panel.hidden && target?.id === id) show();
    onChange();
  }
  async function sendTest() {
    if (!target || send.disabled || send.hidden || panel.hidden) return;
    if (!open.hidden) return show(true);
    const id = target.id,
      previous = attempts.get(id);
    /** @type {Attempt} */
    const attempt = previous && !previous.message ? previous : { key: crypto.randomUUID() };
    attempts.set(id, attempt);
    sending.add(attempt);
    persist();
    send.disabled = true;
    send.textContent = 'Sending…';
    try {
      await post(id, attempt);
    } catch (error) {
      sendFailed(error, id, attempt);
    } finally {
      sending.delete(attempt);
    }
  }
  toggle.addEventListener('click', () => {
    if (!panel.hidden) return close();
    show();
    panel.scrollIntoView({ block: 'nearest' });
  });
  cancel.addEventListener('click', () => {
    close();
    toggle.focus();
  });
  send.addEventListener('click', () => void sendTest());
  check.addEventListener('click', () => void inspect());
  return { start, reset, setAgent, inspect, show, close };
}

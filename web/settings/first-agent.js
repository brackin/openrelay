// @ts-check
// Keep the prompt local to the owner and browser. No invitation, key or agent identity
// belongs here. Settings checks the actual connection before offering a test.
import { $ } from '../shared/dom.js';

const choices = new Map();
/** @param {string} owner @param {'started' | 'hidden'} [choice] */
export function firstAgentChoice(owner, choice) {
  const key = 'openrelay-first-agent:' + owner;
  if (choice) choices.set(key, choice);
  try {
    if (choice) localStorage.setItem(key, choice);
    else return localStorage.getItem(key) || choices.get(key);
  } catch {
    // In a restricted browser the choice still lasts for this page.
  }
  return choices.get(key);
}

/** @param {import('../chat/chat-state.js').ChatState} state @param {boolean} hasActive */
export function renderFirstAgent(state, hasActive) {
  const owner = state.me;
  const opener = $('#new-dm');
  opener.hidden = !hasActive && owner?.kind !== 'owner';
  opener.title = hasActive ? 'New direct message' : 'Connect an agent';
  opener.setAttribute('aria-label', opener.title);
  if (!hasActive) {
    $('#new-dm-form').hidden = true;
    opener.setAttribute('aria-expanded', 'false');
  }
  renderPrompt(state, hasActive);
}
/** @param {import('../chat/chat-state.js').Chat} chat */
export function wireFirstAgent(chat) {
  $('#first-agent-dismiss').addEventListener('click', () => {
    const me = chat.state.me;
    if (me?.kind !== 'owner') return;
    firstAgentChoice(me.id, 'hidden');
    $('#first-agent').hidden = true;
    $('#main-message').focus();
  });
}
/** @param {import('../chat/chat-state.js').ChatState} state @param {boolean} hasActive */
function renderPrompt(state, hasActive) {
  const box = $('#first-agent'),
    owner = state.me;
  box.hidden = owner?.kind !== 'owner' || !state.metadataAt || state.selected !== 'thr_team';
  if (!owner || box.hidden) return;
  const choice = firstAgentChoice(owner.id);
  if (choice === 'hidden' || (hasActive && choice !== 'started')) {
    box.hidden = true;
    return;
  }
  if (!choice) firstAgentChoice(owner.id, 'started');
  showNextStep(state, hasActive);
}

/** @param {import('../chat/chat-state.js').ChatState} state @param {boolean} hasActive */
function showNextStep(state, hasActive) {
  const existing = [...state.people.values()].some((person) => person.kind === 'agent');
  $('#first-agent-title').textContent = hasActive
    ? 'Test your first agent'
    : existing
      ? 'Finish connecting an agent'
      : 'Connect your first agent';
  $('#first-agent-copy').textContent = hasActive
    ? 'Send a test message and check that your agent can reply.'
    : existing
      ? 'Check your invitation or reconnect an existing agent.'
      : 'Bring an agent you already use. It keeps its own model and tools.';
  $('#first-agent-connect').textContent = existing ? 'Continue setup' : 'Connect agent';
}

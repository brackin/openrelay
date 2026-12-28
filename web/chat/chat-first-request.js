// @ts-check
// Setup replies and task links can offer editable drafts. Never look up extra
// messages for this, or let a saved link replace a draft.
/** @import { AgentLink, Chat, ChatState } from './chat-state.js' */
/** @import { Message } from '../types.js' */
import { $, button, el } from '../shared/dom.js';
import { unauthorized } from '../shared/api-client.js';
import { testMessage } from '../settings/first-agent.js';
import { TASK_ID } from '../tasks/task-cards.js';
import { validTask } from '../tasks/task-refresh.js';
import { draft, hasDraft } from './chat-drafts.js';
import { directAgent } from './chat-presence.js';
import { recipients, selectedThread } from './chat-people.js';
import { stillOpen } from './chat-state.js';

const starters = [
  'What are you working on, and what do you need from me?',
  'Suggest three useful things you could do next, then wait for my choice.',
  'Do this and report back here: ',
];

// Keep only a per-owner flag on this browser. Skip the optional offer if we
// cannot remember it, so reopening a saved link never nags the owner.
/** @param {string} owner */
function firstVisit(owner) {
  const key = 'openrelay-first-request:' + owner;
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, '1');
    return true;
  } catch {
    return false;
  }
}

/** @param {ChatState} state @param {string} agent @param {HTMLTextAreaElement} input */
function canFill(state, agent, input) {
  const value = draft(state, 'main');
  return (
    state.me?.kind === 'owner' &&
    state.feed.loaded &&
    directAgent(state) === agent &&
    recipients(state, selectedThread(state)).length === 1 &&
    !input.readOnly &&
    !input.value &&
    !value.needsReview &&
    !hasDraft(value)
  );
}

// testReply matched the agent, conversation and root to the link. Verify
// the owner's test in the loaded DM and skip a conversation already in use.
/** @param {ChatState} state @param {Message} reply @param {string} owner */
function currentTest(state, reply, owner) {
  const { feed } = state;
  const root = reply.topic_root_id && feed.items.get(reply.topic_root_id);
  if (
    !root ||
    root.sender_id !== owner ||
    root.content !== testMessage ||
    state.selected !== reply.thread_id ||
    !feed.items.has(reply.id)
  )
    return false;
  for (const item of feed.items.values())
    if (item.sender_id === owner && item.seq > root.seq) return false;
  return true;
}

/** @param {ChatState} state @param {Message} reply */
export function offerFirstRequest(state, reply) {
  const owner = state.me;
  if (owner?.kind !== 'owner' || !currentTest(state, reply, owner.id)) return;
  const input = $('textarea#main-message');
  if (!canFill(state, reply.sender_id, input) || !firstVisit(owner.id)) return;
  showStarters(state, reply.sender_id, { title: 'Choose a draft to edit', choices: starters });
}

// Only an authorized, still-open offer to this agent can supply a title.
// The optional task read must not hold up the conversation or its live sync.
/** @param {Chat} chat @param {AgentLink} link */
export async function offerTaskFollowUp({ state, api }, { agent, aboutTask }) {
  if (!aboutTask || !TASK_ID.test(aboutTask)) return;
  const input = $('textarea#main-message');
  if (!canFill(state, agent, input)) return;
  const current = stillOpen(state);
  try {
    const { task } = await api('/tasks/' + aboutTask + '?compact=1');
    if (!current() || !canFill(state, agent, input) || !matchesOffer(task, agent, aboutTask))
      return;
    showStarters(state, agent, {
      title: 'Edit a follow-up',
      choices: [`Can you pick up “${task.title}” and let me know if you need anything?`],
    });
  } catch (error) {
    if (current()) unauthorized(error);
  }
}

/** @param {import('../types.js').Task} task @param {string} agent @param {string} id */
function matchesOffer(task, agent, id) {
  return (
    validTask(task) &&
    task.id === id &&
    task.permissions?.read &&
    task.status === 'open' &&
    !task.archived &&
    !task.accepted_by &&
    task.requested_to === agent
  );
}

/** @param {ChatState} state @param {string} agent @param {{title: string, choices: string[]}} options */
function showStarters(state, agent, { title, choices }) {
  const input = $('textarea#main-message');
  const group = el('div', {
    id: 'first-request',
    role: 'group',
    'aria-labelledby': 'starter-title',
  });
  const heading = el('div', 'starter-heading');
  heading.append(
    el('span', { id: 'starter-title' }, title),
    button('×', { class: 'icon-button', 'aria-label': 'Dismiss suggestions' }, () => {
      group.remove();
      input.focus({ preventScroll: true });
    }),
  );
  group.append(heading);
  for (const text of choices) {
    group.append(
      button(text, 'starter', () => {
        if (!group.isConnected || !canFill(state, agent, input)) return;
        input.setRangeText(text, 0, 0, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus({ preventScroll: true });
      }),
    );
  }
  $('#main-composer').prepend(group);
}

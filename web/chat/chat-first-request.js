// @ts-check
// The first visit from a completed setup test can offer editable drafts. Never
// look up extra messages for this, or let a saved link replace a draft.
/** @import { ChatState } from './chat-state.js' */
/** @import { Message } from '../types.js' */
import { $, button, el } from '../shared/dom.js';
import { testMessage } from '../settings/first-agent.js';
import { draft, hasDraft } from './chat-drafts.js';
import { directAgent } from './chat-presence.js';
import { recipients, selectedThread } from './chat-people.js';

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

  const group = el('div', {
    id: 'first-request',
    role: 'group',
    'aria-labelledby': 'starter-title',
  });
  const heading = el('div', 'starter-heading');
  heading.append(
    el('span', { id: 'starter-title' }, 'Choose a draft to edit'),
    button('×', { class: 'icon-button', 'aria-label': 'Dismiss suggestions' }, () => {
      group.remove();
      input.focus({ preventScroll: true });
    }),
  );
  group.append(heading);
  for (const text of starters) {
    group.append(
      button(text, 'starter', () => {
        if (!group.isConnected || !canFill(state, reply.sender_id, input)) return;
        input.setRangeText(text, 0, 0, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus({ preventScroll: true });
      }),
    );
  }
  $('#main-composer').prepend(group);
}

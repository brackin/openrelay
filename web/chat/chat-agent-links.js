// @ts-check
// An agent link names a person, never a conversation to create. Only a DM
// between this owner and that active agent may open without another click.
/** @import { AgentLink, Chat } from './chat-state.js' */
import { $ } from '../shared/dom.js';
import { directAgent } from './chat-presence.js';
import { openNavigation, updateHash } from './chat-navigation.js';
import { setDirectPicker } from './chat-sidebar.js';

// Older conversations can be outside the loaded activity pages. The explicit
// Open chat action reuses that exact pair as well as opening a new chat.
/** @param {Chat} chat @param {AgentLink} link */
export function resolveAgentLink(chat, link) {
  const { state } = chat;
  const agent = state.people.get(link.agent);
  if (state.me?.kind === 'owner' && agent?.kind === 'agent' && agent.active) {
    for (const thread of state.threads.values())
      if (directAgent(state, thread) === agent.id) return thread.id;
    if (!$('#sidebar').getClientRects().length) openNavigation(state);
    setDirectPicker(state, true, link);
  } else setDirectPicker(state, false);
  state.pending = null;
  updateHash(state);
}

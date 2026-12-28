// @ts-check
// Rank local chat matches independently of message search, even while offline.
/** @import { ChatState } from './chat-state.js' */
import { canCompose, isMember, otherMembers, title } from './chat-people.js';
import { customChannel, isChannel, TEAM_THREAD_ID, viewingChat } from './chat-state.js';

// The channel directory owns its names and visibility. A loaded transcript can outlive it.
/** @param {ChatState} state @param {string} id */
function availableChat(state, id) {
  if (customChannel(id)) return state.customChannels.get(id);
  const thread = state.threads.get(id);
  if (id === TEAM_THREAD_ID) return state.teamError ? undefined : thread;
  if (state.me?.kind !== 'agent' || isMember(state, thread)) return thread;
}

/** @param {string} text */
export const fold = (text) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** @param {ChatState} state @param {import('../types.js').Thread} thread */
function chatDetails(state, thread) {
  const current = viewingChat(state) && state.selected === thread.id;
  const observer = !canCompose(state, thread);
  const people = thread.kind === 'direct' ? otherMembers(state, thread) : [];
  const peer = people.length === 1 && !observer ? people[0] : undefined;
  const archived = Boolean(
    /** @type {typeof peer & { archived_at?: string | null }} */ (peer)?.archived_at,
  );
  if (archived && !current && !thread.last_message && !thread.last_message_seq) return;
  return { current, observer, peer, archived, people };
}

/** @param {ChatState} state @param {import('../types.js').Thread} thread @param {string} needle */
function matchChat(state, thread, needle) {
  const name = title(state, thread);
  const label = fold(name);
  if (!label.includes(needle)) return;
  const details = chatDetails(state, thread);
  if (!details || (!needle && (details.observer || details.archived))) return;
  const rank = needle
    ? Number(label !== needle) + Number(!label.startsWith(needle))
    : Number(details.current);
  const recent = details.observer ? 0 : thread.last_message_seq || 0;
  return { thread, name, ...details, rank, recent };
}

/** @param {ChatState} state @param {string} query */
export function chatMatches(state, query) {
  const needle = fold(query.replace(/^[#@]/, '').trim());
  const matches = [];
  for (const id of new Set([...state.customChannels.keys(), ...state.threads.keys()])) {
    if (!id) continue;
    const thread = availableChat(state, id);
    if (!thread) continue;
    const channel = isChannel(id);
    if (channel ? query.startsWith('@') : query.startsWith('#')) continue;
    const match = matchChat(state, thread, needle);
    if (match) matches.push({ ...match, channel });
  }
  return matches.sort((a, b) => a.rank - b.rank || b.recent - a.recent).slice(0, query ? 4 : 6);
}

/** Recheck the directory on activation. @param {ChatState} state @param {string} id */
export function canOpenMatch(state, id) {
  const thread = availableChat(state, id);
  return Boolean(thread && chatDetails(state, thread));
}

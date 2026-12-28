// @ts-check
// Agent activity: the presence lookup, its fences, and the activity dots and labels on person
// avatars and conversation rows. Activity is optional metadata; a failed lookup shows unknown
// activity and never blocks the chat.
/** @import { AgentPresence } from '../types.js' */
/** @import { Chat, ChatState } from './chat-state.js' */
import {
  agentActivity,
  activityClock,
  isReceiving,
  notificationSettings,
  receivingLabel,
} from '../settings/agent-activity.js';
import { unauthorized } from '../shared/api-client.js';
import { $, $$, el, setText } from '../shared/dom.js';
import { METADATA_INTERVAL, paused } from './chat-state.js';
import { avatar, isMember, otherMembers, personName } from './chat-people.js';

// Activity never establishes a receiving method. Only the owner sees the server observation.
/** @param {ChatState} state @param {string | null | undefined} id */
export function receivingFor(state, id) {
  if (!id || state.me?.kind !== 'owner' || !state.presenceAvailable) return;
  const age = Date.now() - state.presenceReceivedAt;
  if (age < 0 || age > 2 * METADATA_INTERVAL) return;
  const item = state.presence.get(id);
  if (item?.active !== 1) return;
  const mode = item.receiving;
  if (isReceiving(mode)) return mode;
}

// The single agent in my DM, never a group or a DM I observe.
/** @param {ChatState} state */
export function directAgent(state) {
  const thread = state.threads.get(state.selected);
  const [agent, second] =
    thread?.kind === 'direct' && isMember(state, thread) ? otherMembers(state, thread) : [];
  return !second && agent?.kind === 'agent' ? agent.id : undefined;
}

/** @param {ChatState} state */
export function paintReceivingHeading(state) {
  const peer = directAgent(state);
  const mode = receivingFor(state, peer);
  const status = $('a#thread-receiving');
  if (mode && peer) status.href = notificationSettings(peer);
  else status.removeAttribute('href');
  setText(status, mode ? receivingLabel(mode) : '');
  status.hidden = !mode;
  $('#thread-summary').hidden = Boolean(mode);
}

/** @param {ChatState} state @param {string | undefined} id */
function activityFor(state, id) {
  return agentActivity(id ? state.presence.get(id) : undefined, {
    available: state.presenceAvailable,
    now: activityClock(state.presenceObservedAt, state.presenceReceivedAt),
  });
}
/** @param {HTMLElement} element @param {ReturnType<typeof activityFor>} activity */
function paintThreadActivity(element, activity) {
  element.textContent = activity.label;
  const status = element.closest('.thread-item')?.querySelector('.thread-when');
  if (status instanceof HTMLElement) {
    status.textContent = activity.state === 'disabled' ? activity.label : '';
    status.title = activity.detail;
  }
}
// The dot and Notify menu describe receiving. Recent actions stay available separately.
/** @param {ChatState} state @param {HTMLElement} element */
export function paintActivity(state, element) {
  const id = element.dataset.activityId;
  const activity = activityFor(state, id);
  const mode = receivingFor(state, id);
  const label = mode && receivingLabel(mode);
  element.title = label ? label + '. ' + activity.detail : activity.detail;
  if (element.classList.contains('attention-activity')) {
    element.textContent = label || activity.label;
    element.classList.toggle('is-active', mode === 'configured');
  }
  if (element.classList.contains('thread-activity')) paintThreadActivity(element, activity);
  const dot = element.querySelector('.presence-dot');
  if (dot) {
    dot.className = 'presence-dot is-' + activity.state;
    if (mode) dot.setAttribute('data-receiving', mode);
    else dot.removeAttribute('data-receiving');
    dot.setAttribute('aria-label', label || activity.label);
  }
}
// Repaints every activity label, at most once a metadata interval unless forced.
/** @param {Chat} chat */
export function refreshActivity({ state, tasks, receipts }, { force = false } = {}) {
  if (!force && Date.now() - state.activityRenderedAt < METADATA_INTERVAL) return;
  for (const element of $$('[data-activity-id]')) paintActivity(state, element);
  paintReceivingHeading(state);
  tasks.refreshReceiving();
  receipts.refreshReceiving();
  state.activityRenderedAt = Date.now();
}
/** @param {ChatState} state @param {string} id */
export function personAvatar(state, id, { activity = false } = {}) {
  const element = el('span', 'person-avatar'),
    name = personName(state, id);
  element.dataset.personId = id;
  element.title = name;
  element.append(avatar(state, name, id));
  if (activity && state.people.get(id)?.kind === 'agent') {
    element.dataset.activityId = id;
    const dot = el('span', 'presence-dot');
    dot.setAttribute('role', 'img');
    element.append(dot);
    paintActivity(state, element);
  }
  return element;
}
/** @param {ChatState} state */
export function resetPresence(state) {
  // Keep the single request slot occupied until the old request settles.
  if (state.presencePending) {
    state.presencePending.stale = true;
    state.presencePending.retry = false;
  }
  state.presence.clear();
  state.presenceAvailable = false;
  state.presenceObservedAt = null;
  state.presenceRequestedAt = state.presenceReceivedAt = state.activityRenderedAt = 0;
}
// Presence is looked up for people, one request at a time, at most once a metadata interval
// unless forced, and not while the page is paused.
/** @param {ChatState} state @param {boolean} force */
function presenceDue(state, force) {
  if (!state.me || paused()) return false;
  if (state.presencePending) {
    // Reconnect may precede the old response. Queue just one fresh observation.
    if (state.presencePending.stale) state.presencePending.retry = true;
    return false;
  }
  return force || Date.now() - state.presenceRequestedAt >= METADATA_INTERVAL;
}
// Keeps a presence response: who is active, as of when the server observed it.
/** @param {ChatState} state @param {AgentPresence} presence */
function absorbPresence(state, presence) {
  state.presenceAvailable = Array.isArray(presence?.items);
  state.presence = new Map(
    (state.presenceAvailable ? presence.items : [])
      .filter((person) => typeof person?.id === 'string')
      .map((person) => [person.id, person]),
  );
  state.presenceObservedAt = presence?.observed_at || null;
  state.presenceReceivedAt = Date.now();
}
/** @param {Chat} chat */
export async function refreshPresence(chat, { force = false } = {}) {
  const { state, api } = chat;
  if (!presenceDue(state, force)) return;
  const request = { stale: false, retry: false };
  state.presencePending = request;
  state.presenceRequestedAt = Date.now();
  try {
    const presence = await api('/agents/presence');
    if (request.stale) return;
    absorbPresence(state, presence);
  } catch (error) {
    if (request.stale || unauthorized(error)) return;
    // Activity is optional metadata. A failed lookup must neither imply that
    // an agent is offline nor interrupt loading the conversation itself.
    state.presenceAvailable = false;
  } finally {
    if (state.presencePending === request) {
      state.presencePending = null;
      if (request.retry) void refreshPresence(chat, { force: true });
    }
  }
  refreshActivity(chat, { force: true });
}

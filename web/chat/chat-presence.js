// @ts-check
// Agent activity: the presence lookup, its fences, and the activity dots and labels on person
// avatars and conversation rows. Activity is optional metadata; a failed lookup shows unknown
// activity and never blocks the chat.
/** @import { Presence } from '../settings/agent-activity.js' */
/** @import { Chat, ChatState } from './chat-state.js' */
import { agentActivity, activityClock } from '../settings/agent-activity.js';
import { unauthorized } from '../shared/api-client.js';
import { $$, el } from '../shared/dom.js';
import { METADATA_INTERVAL, paused } from './chat-state.js';
import { avatar, personName } from './chat-people.js';

/** @param {ChatState} state @param {string | undefined} id */
function activityFor(state, id) {
  return agentActivity(id ? state.presence.get(id) : undefined, {
    available: state.presenceAvailable,
    now: activityClock(state.presenceObservedAt, state.presenceReceivedAt),
  });
}
// Paints an activity label or avatar. A sidebar row's dot says it; the full label stays the row's
// accessible text and tooltip, and only "Disabled" shows as words. A Notify menu row shows the
// full label.
/** @param {ChatState} state @param {HTMLElement} element */
export function paintActivity(state, element) {
  const activity = activityFor(state, element.dataset.activityId);
  element.title = activity.detail;
  // A Notify menu row shows the full label, green while active.
  if (element.classList.contains('attention-activity')) {
    element.textContent = activity.label;
    element.classList.toggle('is-active', activity.state === 'active');
  }
  if (element.classList.contains('thread-activity')) {
    element.textContent = activity.label;
    const status = element.closest('.thread-item')?.querySelector('.thread-when');
    if (status instanceof HTMLElement) {
      status.textContent = activity.state === 'disabled' ? activity.label : '';
      status.title = activity.detail;
    }
  }
  const dot = element.querySelector('.presence-dot');
  if (dot) {
    dot.className = 'presence-dot is-' + activity.state;
    dot.setAttribute('aria-label', activity.label);
  }
}
// Repaints every activity label, at most once a metadata interval unless forced.
/** @param {ChatState} state */
export function refreshActivity(state, { force = false } = {}) {
  if (!force && Date.now() - state.activityRenderedAt < METADATA_INTERVAL) return;
  for (const element of $$('[data-activity-id]')) paintActivity(state, element);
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
  if (state.presencePending) state.presencePending.stale = true;
  state.presence.clear();
  state.presenceAvailable = false;
  state.presenceObservedAt = null;
  state.presenceRequestedAt = state.presenceReceivedAt = state.activityRenderedAt = 0;
}
// Presence is looked up for people, one request at a time, at most once a metadata interval
// unless forced, and not while the page is paused.
/** @param {ChatState} state @param {boolean} force */
function presenceDue(state, force) {
  if (!state.me || state.presencePending || paused()) return false;
  return force || Date.now() - state.presenceRequestedAt >= METADATA_INTERVAL;
}
// Keeps a presence response: who is active, as of when the server observed it.
/** @param {ChatState} state @param {{items:Presence[], observed_at:string}} presence */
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
export async function refreshPresence({ state, api }, { force = false } = {}) {
  if (!presenceDue(state, force)) return;
  const request = { stale: false };
  state.presencePending = request;
  state.presenceRequestedAt = Date.now();
  try {
    const presence = await api('/agents/presence');
    if (request.stale) return;
    absorbPresence(state, presence);
    refreshActivity(state, { force: true });
  } catch (error) {
    if (request.stale || unauthorized(error)) return;
    // Activity is optional metadata. A failed lookup must neither imply that
    // an agent is offline nor interrupt loading the conversation itself.
    state.presenceAvailable = false;
    refreshActivity(state, { force: true });
  } finally {
    if (state.presencePending === request) state.presencePending = null;
  }
}

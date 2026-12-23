// @ts-check
// Agent activity: the presence lookup, its fences, and the activity dots and labels on person
// avatars and conversation rows. Activity is optional metadata; a failed lookup shows unknown
// activity and never blocks the chat.
/** @import { Chat, ChatState } from './chat-state.js' */
import { agentActivity, activityClock } from '../settings/agent-activity.js';
import { unauthorized } from '../shared/api-client.js';
import { el } from '../shared/dom.js';
import { METADATA_INTERVAL, paused } from './chat-state.js';
import { avatar, personName } from './chat-people.js';

/** @param {ChatState} state @param {string | undefined} id */
function activityFor(state, id) {
  return agentActivity(
    state.presence.get(/** @type {string} Rows with activity have an ID. */ (id)),
    {
      available: state.presenceAvailable,
      now: activityClock(state.presenceObservedAt, state.presenceReceivedAt),
    },
  );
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
    const short = element.closest('.thread-item')?.querySelector('.thread-when');
    if (short instanceof HTMLElement) {
      short.textContent = activity.state === 'disabled' ? activity.short : '';
      short.title = activity.detail;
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
  for (const element of /** @type {NodeListOf<HTMLElement>} Labels are HTML elements. */ (
    document.querySelectorAll('[data-activity-id]')
  ))
    paintActivity(state, element);
  state.activityRenderedAt = Date.now();
}
/** @param {ChatState} state @param {string} id */
export function personAvatar(state, id, { activity = false } = {}) {
  const element = el('span', 'person-avatar');
  element.dataset.personId = id;
  element.title = personName(state, id);
  element.append(avatar(state, personName(state, id), id));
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
  state.presenceGeneration++;
  state.presence.clear();
  state.presenceAvailable = false;
  state.presenceObservedAt = null;
  state.presenceRequestedAt = state.presenceReceivedAt = state.activityRenderedAt = 0;
}
// Presence is looked up for people, one request at a time, at most once a metadata interval
// unless forced, and not while the page is paused.
/** @param {ChatState} state @param {boolean} force */
function presenceDue(state, force) {
  if (!state.me || state.me.kind === 'agent' || state.presencePending || paused()) return false;
  return force || Date.now() - state.presenceRequestedAt >= METADATA_INTERVAL;
}
// Keeps a presence response: who is active, as of when the server observed it.
/** @param {ChatState} state @param {any} presence */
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
  const generation = state.presenceGeneration,
    token = {};
  state.presencePending = token;
  state.presenceRequestedAt = Date.now();
  // Signing in or out, or going offline, resets presence and its generation.
  const valid = () => generation === state.presenceGeneration;
  try {
    const presence = await api('/agents/presence');
    if (!valid()) return;
    absorbPresence(state, presence);
    refreshActivity(state, { force: true });
  } catch (error) {
    if (!valid() || unauthorized(error)) return;
    // Activity is optional metadata. A failed lookup must neither imply that
    // an agent is offline nor interrupt loading the conversation itself.
    state.presenceAvailable = false;
    refreshActivity(state, { force: true });
  } finally {
    if (state.presencePending === token) state.presencePending = null;
  }
}

// @ts-check
// Agent activity: the presence lookup, its fences, and the activity dots and labels on person
// avatars and conversation rows. Activity is optional metadata; a failed lookup shows unknown
// activity and never blocks the chat.
/** @import { AgentPresence } from '../types.js' */
/** @import { Chat, ChatState, PaneName } from './chat-state.js' */
import {
  agentActivity,
  activityClock,
  isReceiving,
  notificationSettings,
  receivingLabel,
} from '../settings/agent-activity.js';
import { unauthorized } from '../shared/api-client.js';
import { $, $$, el, setText } from '../shared/dom.js';
import { METADATA_INTERVAL, PANES, paused, isChannel } from './chat-state.js';
import { avatar, isMember, otherMembers, personName, plural } from './chat-people.js';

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

// Describe settings without implying an agent will receive this particular notification.
/** @param {number} configured @param {number} manual */
function receivingSummary(configured, manual) {
  if (!configured) return plural(manual, 'agent checks when asked', 'agents check when asked');
  if (!manual) return 'Automatic notifications for ' + plural(configured, 'agent', 'agents');
  return (
    configured + ' set to automatic · ' + plural(manual, 'checks when asked', 'check when asked')
  );
}

/** @param {ChatState} state @param {string[]} ids */
function attentionWarning(state, ids) {
  if (ids.length > 1)
    return { text: ids.length + ' agents need attention', href: '/agents.html#receiving' };
  const name = personName(state, ids[0]);
  return {
    text: (name.length <= 30 ? name : '1 agent') + ' needs attention',
    href: notificationSettings(ids[0]),
  };
}

// Missing or stale observations must not turn a partial count into a total. A known
// problem can still be fixed even if we cannot classify every other recipient.
/** @param {ChatState} state @param {string[]} ids */
function receivingHint(state, ids) {
  const count = { manual: 0, configured: 0 },
    warnings = [];
  let unknown = false;
  for (const id of ids) {
    if (state.people.get(id)?.kind !== 'agent') continue;
    const mode = receivingFor(state, id);
    if (!mode) unknown = true;
    else if (mode === 'attention') warnings.push(id);
    else count[mode]++;
  }
  if (warnings.length) return attentionWarning(state, warnings);
  if (!unknown && (count.manual || count.configured))
    return { text: receivingSummary(count.configured, count.manual), href: '' };
}

/** @param {ChatState} state @param {PaneName} prefix */
function writingToChannel(state, prefix) {
  const send = $(`button#${prefix}-send`),
    thread = PANES[prefix].thread(state)?.id;
  return (
    state.me?.kind === 'owner' &&
    !send.disabled &&
    send.dataset.state === 'ready' &&
    isChannel(thread)
  );
}
/** @param {ChatState} state @param {PaneName} prefix @param {string[]} ids */
export function paintComposerHint(state, prefix, ids) {
  const hint = $(`a#${prefix}-receiving-note`);
  const result = writingToChannel(state, prefix) ? receivingHint(state, ids) : undefined;
  const text = result?.text || '';
  if (hint.textContent === text && hint.getAttribute('href') === (result?.href || null)) return;
  setText(hint, text);
  if (result?.href) hint.setAttribute('href', result.href);
  else hint.removeAttribute('href');
  hint.hidden = !result;
}

// The single agent in my DM, never a group or a DM I observe.
/** @param {ChatState} state @param {import('../types.js').Thread} [thread] */
export function directAgent(state, thread = state.threads.get(state.selected)) {
  const [agent, second] =
    thread?.kind === 'direct' && isMember(state, thread) ? otherMembers(state, thread) : [];
  return !second && agent?.kind === 'agent' ? agent.id : undefined;
}

/** @param {ChatState} state */
export function ownerPeer(state) {
  return state.me?.kind === 'owner' ? directAgent(state) : undefined;
}

/** @param {ChatState} state */
export function paintReceivingHeading(state) {
  const peer = ownerPeer(state);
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
export function refreshActivity({ state, tasks, receipts, actions }, { force = false } = {}) {
  if (!force && Date.now() - state.activityRenderedAt < METADATA_INTERVAL) return;
  for (const element of $$('[data-activity-id]')) paintActivity(state, element);
  paintReceivingHeading(state);
  actions.refreshComposerHints();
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
    // Only the owner can see receiving status. Everyone gets the activity tooltip.
    if (state.me?.kind === 'owner')
      element.append(el('span', { class: 'presence-dot', role: 'img' }));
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

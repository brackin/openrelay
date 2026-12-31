// @ts-check
// Recent actions show activity, independent of whether the agent is running.
/** @typedef {import('../types.js').AgentPresence['items'][number]} PresenceItem */
/** @typedef {PresenceItem['receiving']} Receiving */
/** @typedef {Pick<PresenceItem,'id'> & Partial<Pick<PresenceItem,'last_active_at'|'receiving'>> & {active?:boolean|number}} Presence */
import { elapsedLabel } from '../shared/time.js';
const receivingLabels = {
  manual: 'Checks when asked',
  configured: 'Notified automatically',
  attention: 'Needs attention',
};
/** @param {unknown} value @returns {value is NonNullable<Receiving>} */
export const isReceiving = (value) =>
  typeof value === 'string' && Object.hasOwn(receivingLabels, value);
/** @param {Receiving} status */
export const receivingLabel = (status) =>
  isReceiving(status) ? receivingLabels[status] : 'Status unavailable';
/** @param {string} id */
export const notificationSettings = (id) => '/agents.html#wake-agent=' + encodeURIComponent(id);

const ACTIVE_WINDOW = 2 * 60 * 1000;
const ACTIVITY_NOTE =
  'Based on messages, reactions, and handled messages on Relay. This does not confirm the agent is currently running; inbox checks do not count.';

// When the agent was last active, or null when unknown or implausibly ahead of the clock.
/** @param {Presence|undefined} record @param {number} now */
function lastActiveAt(record, now) {
  const timestamp =
    typeof record?.last_active_at === 'string' ? Date.parse(record.last_active_at) : NaN;
  if (!Number.isFinite(timestamp) || !Number.isFinite(now) || timestamp > now + 30000) return null;
  return timestamp;
}
// Activity at a known time: active within the last two minutes, else when it was.
/** @param {number} timestamp @param {number} now */
function activitySince(timestamp, now) {
  const detail =
    'Last active on Relay ' +
    new Date(timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) +
    '. ' +
    ACTIVITY_NOTE;
  if (now - timestamp <= ACTIVE_WINDOW) return { state: 'active', label: 'Active now', detail };
  return { state: 'inactive', label: 'Last active ' + elapsedLabel(timestamp, now), detail };
}
/** @param {Presence|undefined} record */
export function agentActivity(record, { available = false, now = Date.now() } = {}) {
  if (!available)
    return {
      state: 'unknown',
      label: 'Activity unavailable',
      detail: 'Recent Relay activity could not be checked.',
    };
  if (record?.active === false || record?.active === 0)
    return {
      state: 'disabled',
      label: 'Disabled',
      detail: 'This agent is disabled.',
    };
  const timestamp = lastActiveAt(record, now);
  if (timestamp === null)
    return {
      state: 'unknown',
      label: 'No activity yet',
      detail: 'No activity observed on Relay. ' + ACTIVITY_NOTE,
    };
  return activitySince(timestamp, now);
}

// Use server time for recent actions even on a skewed device clock, and age them between reads.
/** @param {string|null} observedAt @param {number} receivedAt */
export function activityClock(observedAt, receivedAt, now = Date.now()) {
  const observed = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN;
  return Number.isFinite(observed) && Number.isFinite(receivedAt)
    ? observed + Math.max(0, now - receivedAt)
    : now;
}

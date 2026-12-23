// @ts-check
// The workspace uses short dates, adding the year only when it differs from the reference clock.
/** @param {Date} date @param {Date} [today] @param {'short' | 'long'} [month] */
export function shortDate(date, today = date, month = 'short') {
  return date.toLocaleDateString(undefined, {
    month,
    day: 'numeric',
    ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}
/** Use local calendar days even across a daylight saving change.
 * @param {Date} date @param {Date} now @param {'short' | 'long'} [month] */
export function calendarDay(date, now, month = 'short') {
  const day = date.toDateString();
  if (day === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return day === yesterday.toDateString() ? 'Yesterday' : shortDate(date, now, month);
}
/** @param {Date} date */
export const clockTime = (date) =>
  date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** Inbox rows include the year for older messages. Reply trailers always omit it.
 * @param {string | undefined} value */
export function messageTime(value, { includeYear = true } = {}) {
  const date = new Date(value ?? '');
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? clockTime(date)
    : shortDate(date, includeYear ? today : undefined);
}

/** @param {number} age @param {Date} date @param {number} now */
export function elapsedLabel(age, date, now) {
  if (age < 60000) return { long: 'just now', short: 'now' };
  if (age >= 86400000) {
    const day = shortDate(date, new Date(now));
    return { long: day, short: day };
  }
  const short = age < 3600000 ? Math.floor(age / 60000) + 'm' : Math.floor(age / 3600000) + 'h';
  return { long: short + ' ago', short };
}
/** @param {string | null | undefined} value */
export function ago(value, now = Date.now()) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? elapsedLabel(now - time, new Date(time), now).long : '';
}

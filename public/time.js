// @ts-check
// The workspace uses short dates, adding the year only when it differs from the reference clock.
/** @param {Date} date @param {Date} today */
export function shortDate(date, today) {
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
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

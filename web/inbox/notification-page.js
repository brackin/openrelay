// @ts-check
// The badge and the open Inbox read the same feed. Only the open Inbox owns
// a snapshot that the reader can mark read.
/** @import { NotificationItem } from '../types.js' */
/** @import { Api } from '../shared/api-client.js' */
import { appendPage, validRows } from '../shared/pages.js';

/** @typedef {{ items:NotificationItem[], next_cursor:string, has_more:boolean, unread_count:number, latest_seq:string }} NotificationPage */
/** @param {unknown} value @returns {value is string} */
const sequence = (value) => typeof value === 'string' && /^\d+$/.test(value);

/** Check the fields that the row needs before replacing the visible page.
 * @param {NotificationItem} item */
function hasPreview(item) {
  return (
    sequence(item.seq) &&
    typeof item.preview === 'string' &&
    typeof item.thread_id === 'string' &&
    typeof item.sender?.id === 'string' &&
    typeof item.sender.name === 'string' &&
    typeof item.conversation?.title === 'string' &&
    Number.isFinite(Date.parse(item.created_at))
  );
}

/** Newest first, strictly below the requested cursor and never beyond the read cutoff.
 * @param {NotificationPage} page @param {string | null} before */
function ordered({ items, latest_seq, next_cursor, has_more }, before) {
  if (has_more && !items.length) return false;
  if (next_cursor !== (items.at(-1)?.seq ?? before ?? '0')) return false;
  const latest = BigInt(latest_seq);
  return items.every((item, index) => {
    if (!hasPreview(item)) return false;
    const seq = BigInt(item.seq);
    const previous = index ? items[index - 1].seq : before;
    return seq > 0n && seq <= latest && (!previous || seq < BigInt(previous));
  });
}

/** @param {NotificationPage} page @param {number} limit */
function validPage(page, limit) {
  return (
    Number.isSafeInteger(page.unread_count) &&
    page.unread_count >= 0 &&
    sequence(page.latest_seq) &&
    typeof page.has_more === 'boolean' &&
    validRows(page.items) &&
    page.items.length <= limit
  );
}

/** @param {Api} api @param {string} principal
 * @param {{limit?:number,before?:string|null,unreadOnly?:boolean}} [options] */
export async function readNotifications(
  api,
  principal,
  { limit = 1, before = null, unreadOnly = false } = {},
) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set('before', before);
  if (unreadOnly) params.set('unread_only', 'true');
  params.set('expected_principal_id', principal);
  /** @type {NotificationPage} */
  const page = await api('/browser/notifications?' + params);
  if (!validPage(page, limit) || !ordered(page, before))
    throw new Error('Couldn’t confirm the Inbox page.');
  return page;
}

/** @param {Api} api @param {string} principal @param {string} through */
export async function markNotifications(api, principal, through) {
  const result = await api('/browser/notifications/read', {
    method: 'POST',
    data: { through_seq: through, expected_principal_id: principal },
  });
  if (result.ok !== true || !Number.isSafeInteger(result.marked_read) || result.marked_read < 0)
    throw new Error('Couldn’t confirm the read mark.');
}

/** Older pages can extend the list without changing the displayed cutoff or count.
 * @param {NotificationPage} current @param {NotificationPage} older */
export function addEarlier(current, older) {
  return {
    ...current,
    items: appendPage(current.items, older.items),
    next_cursor: older.next_cursor,
    has_more: older.has_more,
  };
}

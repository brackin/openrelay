// @ts-check
// A history download includes its own directory, even if Settings is still loading or stale.
import { api, state } from './settings-session.js';
import { el } from '../shared/dom.js';
import { toast } from '../shared/modal.js';

const incomplete = () =>
  new Error('Couldn’t confirm the complete history export. Please try again.');

/** @typedef {{id:string, seq?:number}} Row */
/** @param {Row[]} rows */
function validRows(rows) {
  return Array.isArray(rows) && rows.every((item) => typeof item?.id === 'string' && item.id);
}

/** Both lists use ascending numeric cursors. A partial page must never look like the last one.
 * @param {{items:Row[],has_more:boolean,next_cursor:string}} page @param {number} after */
function nextCursor(page, after) {
  if (
    !validRows(page.items) ||
    typeof page.has_more !== 'boolean' ||
    typeof page.next_cursor !== 'string' ||
    !/^\d+$/.test(page.next_cursor)
  )
    throw incomplete();
  const next = Number(page.next_cursor);
  if (
    !Number.isSafeInteger(next) ||
    (page.items.length ? next <= after : next !== after || page.has_more)
  )
    throw incomplete();
  return next;
}

/** @param {Row[]} rows @param {number} after @param {number} next */
function checkMessages(rows, after, next) {
  for (const { seq } of rows) {
    if (seq === undefined || !Number.isSafeInteger(seq) || seq <= after) throw incomplete();
    after = seq;
  }
  if (after !== next) throw incomplete();
}

/** @param {'/export'|'/threads'} path @param {number} epoch */
async function allPages(path, epoch) {
  const items = [];
  let after = 0;
  while (epoch === state.epoch) {
    const page = await api(`${path}?after=${after}&limit=100`);
    const next = nextCursor(page, after);
    if (path === '/export') checkMessages(page.items, after, next);
    items.push(...page.items);
    if (!page.has_more) break;
    after = next;
  }
  return items;
}

export async function exportHistory() {
  const { epoch, me } = state;
  const [directory, messages, threads] = await Promise.all([
    api('/principals'),
    allPages('/export', epoch),
    allPages('/threads', epoch),
  ]);
  if (epoch !== state.epoch || !me) return;
  /** @type {Row[]} */
  const principals = directory.items;
  if (!validRows(principals) || !principals.some((entry) => entry.id === me.id)) throw incomplete();
  const history = {
    instance: location.origin,
    exported_at: new Date().toISOString(),
    principals,
    threads,
    messages,
  };
  const blob = new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' });
  const link = el('a');
  link.href = URL.createObjectURL(blob);
  link.download = `openrelay-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  toast('Message history exported.');
}

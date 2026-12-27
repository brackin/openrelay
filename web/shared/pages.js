// @ts-check
// Only lists with ascending decimal cursors use forwardPage. Message history also pages backwards.

/** @param {{id:string}[]} rows */
export function validRows(rows) {
  return Array.isArray(rows) && rows.every((item) => typeof item?.id === 'string' && item.id);
}

/** @param {{items:{id:string}[],has_more:boolean,next_cursor:string}} page @param {string} after */
export function forwardPage({ items, has_more, next_cursor }, after) {
  if (!validRows(items) || typeof has_more !== 'boolean') return false;
  if (typeof next_cursor !== 'string' || !/^\d+$/.test(next_cursor)) return false;
  return items.length ? BigInt(next_cursor) > BigInt(after) : !has_more && next_cursor === after;
}

/** Keep the first copy of each row, including when pages overlap during a refresh.
 * @template {{id:string}} T
 * @param {Map<string,T>} rows @param {T[]} page */
export function addPage(rows, page) {
  for (const item of page) if (!rows.has(item.id)) rows.set(item.id, item);
}

/** @template {{id:string}} T
 * @param {T[]} items @param {T[]} page */
export function appendPage(items, page) {
  const rows = new Map(items.map((item) => [item.id, item]));
  addPage(rows, page);
  return [...rows.values()];
}

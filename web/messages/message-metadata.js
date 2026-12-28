// @ts-check
// Bounded metadata batches for read receipts and reactions, and the one refresh loop that
// fetches them.
import { isRecord, unauthorized } from '../shared/api-client.js';

export const METADATA_BATCH_SIZE = 50;

// A hidden or detached message has no box and doesn't join the batch.
// Each rendered message is a single flex box. Read its rect just once.
/** @param {HTMLElement} element @param {Map<Element, DOMRect>} viewports */
function messageVisible(element, viewports) {
  const message = element.closest('.message'),
    pane = message?.closest('.message-scroll,.topic-scroll');
  const bounds = message?.getClientRects()[0];
  if (!pane || !bounds) return null;
  let viewport = viewports.get(pane);
  if (!viewport) {
    viewport = pane.getBoundingClientRect();
    viewports.set(pane, viewport);
  }
  return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
}

/**
 * Keep priority IDs first, then fill the remaining slots from a rotating window.
 * @param {string[]} ids @param {string[]} priority @param {{rotation: number, limit: number}} page
 */
export function rotatingIds(ids, priority, { rotation, limit }) {
  const selected = new Set(priority);
  for (let i = 0; i < ids.length && selected.size < limit; i++)
    selected.add(ids[(rotation + i) % ids.length]);
  return [...selected].slice(0, limit);
}

/** @param {string[]} newest @param {string[]} visible @param {number} rotation */
export function metadataIds(newest, visible, rotation) {
  return rotatingIds(newest, [...visible, ...newest.slice(0, 10)], {
    rotation,
    limit: METADATA_BATCH_SIZE,
  });
}

/**
 * @param {HTMLElement[]} elements
 * @param {string} prefix
 * @param {number} rotation
 */
export function messageMetadataBatches(elements, prefix, rotation) {
  /** @type {Map<string, Map<string, { id:string, seq:number, visible:boolean }>>} */
  const grouped = new Map();
  /** @type {Map<Element, DOMRect>} */
  const viewports = new Map();
  for (const element of elements) {
    const threadId = element.dataset[prefix + 'Thread'],
      id = element.dataset[prefix + 'Message'];
    const visible = messageVisible(element, viewports);
    if (!id || !threadId || visible === null) continue;
    let messages = grouped.get(threadId);
    if (!messages) {
      messages = new Map();
      grouped.set(threadId, messages);
    }
    messages.set(id, {
      id,
      seq: Number(element.dataset[prefix + 'Seq']),
      visible: visible || !!messages.get(id)?.visible,
    });
  }
  return [...grouped].map(([threadId, messages]) => {
    const all = [...messages.values()].sort((a, b) => b.seq - a.seq);
    const newest = all.map((row) => row.id);
    const visible = all.filter((row) => row.visible).map((row) => row.id);
    return { threadId, ids: metadataIds(newest, visible, rotation) };
  });
}

/** @template T @param {BatchOptions<T>} options @param {(id:string) => boolean} skip */
function metadataCache({ merge, rows, prefix }, skip) {
  /** @type {Map<string, T>} */
  const cache = new Map();
  /** @type {Set<string>} */
  const failed = new Set();
  // Missing metadata must not remove a known result, including a previous read receipt.
  /** @param {string} id @param {unknown} item */
  function update(id, item) {
    const previous = cache.get(id);
    const next = merge(item, previous);
    if (!next) {
      if (failed.has(id)) return false;
      failed.add(id);
    } else {
      if (!failed.delete(id) && previous && JSON.stringify(previous) === JSON.stringify(next))
        return false;
      cache.set(id, next);
    }
    return true;
  }

  /** @param {string[]} ids @param {unknown} data @param {Set<string>} changed */
  function applyBatch(ids, data, changed) {
    const items = isRecord(data) && Array.isArray(data.items) ? data.items : [];
    /** @type {Map<string, unknown>} */
    const byId = new Map();
    for (const item of items)
      if (isRecord(item) && typeof item.message_id === 'string') byId.set(item.message_id, item);
    let complete = true;
    for (const id of ids) {
      if (skip(id)) {
        complete = false;
        continue;
      }
      if (update(id, byId.get(id))) changed.add(id);
      if (failed.has(id)) complete = false;
    }
    return complete;
  }
  // Select before filtering. An older cached row may have missed a read while
  // hidden or outside the previous rotating page. Never reuse it on return.
  /** @param {{threadId: string, ids: string[]}[]} page @param {Coverage | null} previous
   * @param {RefreshOptions<T>} options */
  function needed(page, previous, { revision, canReuse }) {
    if (!canReuse || !previous || previous.revision !== revision) return page;
    /** @param {string} id */
    const missing = (id) => {
      const item = cache.get(id);
      return !previous.ids.has(id) || failed.has(id) || !item || !canReuse(item);
    };
    return page
      .map(({ threadId, ids }) => ({ threadId, ids: ids.filter(missing) }))
      .filter((batch) => batch.ids.length);
  }
  // Only measure rows that need a retry. Reactions also load uncached controls.
  function needsRefresh({ includeMissing = false } = {}) {
    if (!includeMissing && !failed.size) return false;
    return rows().some((row) => {
      const id = row.dataset[prefix + 'Message'];
      return (
        id &&
        (failed.has(id) || (includeMissing && !cache.has(id))) &&
        row.closest('.message')?.getClientRects().length
      );
    });
  }
  return { cache, failed, applyBatch, needed, needsRefresh };
}

/** @typedef {{ revision: string, ids: Set<string> }} Coverage */
/** @template T @typedef {{ revision?: string, canReuse?: (item: T) => boolean, row?: HTMLElement }} RefreshOptions */
/** @param {string} kind @param {{ threadId: string, ids: string[] }} batch */
function metadataUrl(kind, { threadId, ids }) {
  return `/threads/${encodeURIComponent(threadId)}/${kind}?message_ids=${ids.map(encodeURIComponent).join(',')}`;
}

/**
 * One bounded read per conversation. A missing or malformed item leaves the last
 * good value in place. Only changed values and availability changes need paint.
 * @template T
 * @typedef {{ api: import('../shared/api-client.js').Api, kind: string, prefix: string, rows: () => HTMLElement[],
 *   merge: (item:unknown, previous:T | undefined) => T | null, busy?: (id:string) => boolean, paint: (ids:Set<string>) => void }} BatchOptions
 */
// A single outstanding delivery can settle without any read. Recheck
// just that row without measuring or advancing the rotating page.
/** @template T @param {BatchOptions<T>} source @param {number} rotation @param {HTMLElement} [row] */
function metadataPage({ rows, prefix }, rotation, row) {
  if (document.hidden) return [];
  return messageMetadataBatches(row ? [row] : rows(), prefix, rotation);
}
/** @template T @param {BatchOptions<T>} source */
export function createMetadataBatcher(source) {
  const { api, kind, busy, paint } = source;
  // Each in-flight read owns a set of IDs superseded by a local write.
  /** @type {Set<string> | null} */
  let pending = null;
  let rotation = 0;
  /** @type {Coverage | null} */
  let previous = null;
  const { cache, failed, applyBatch, needed, needsRefresh } = metadataCache(source, (id) =>
    Boolean(pending?.has(id) || busy?.(id)),
  );
  /** @param {{ids: string[]}[]} batches @param {PromiseSettledResult<unknown>[]} responses @param {boolean} rotate */
  function applyResponses(batches, responses, rotate) {
    let complete = true;
    const changed = new Set();
    for (const [index, response] of responses.entries()) {
      if (response.status === 'rejected' && unauthorized(response.reason)) return false;
      const data = response.status === 'fulfilled' ? response.value : null;
      if (!applyBatch(batches[index].ids, data, changed)) complete = false;
    }
    if (rotate) rotation += 20;
    if (changed.size) paint(changed);
    return complete;
  }
  /** @param {RefreshOptions<T>} options */
  async function refresh(options = {}) {
    if (pending) return false;
    const page = metadataPage(source, rotation, options.row);
    const batches = needed(page, previous, options);
    previous = null;
    if (!page.length) return true;
    const request = new Set();
    pending = request;
    try {
      const responses = await Promise.allSettled(
        batches.map((batch) => api(metadataUrl(kind, batch))),
      );
      if (pending !== request) return false;
      const complete = applyResponses(batches, responses, !options.row);
      if (complete && options.revision)
        previous = { revision: options.revision, ids: new Set(page.flatMap((batch) => batch.ids)) };
      return complete;
    } finally {
      if (pending === request) pending = null;
    }
  }
  return {
    cache,
    failed,
    refresh,
    needsRefresh,
    /** @param {string} id */
    supersede(id) {
      pending?.add(id);
    },
    reset(clear = false) {
      pending = null;
      previous = null;
      rotation = 0;
      if (clear) {
        cache.clear();
        failed.clear();
      }
    },
  };
}

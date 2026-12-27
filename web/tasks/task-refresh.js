// @ts-check
// Fetch once per task even when several messages link to it. A transient error
// must never change whether another card (e.g. a revoked offer) can be retried.
import { unauthorized } from '../shared/api-client.js';
/** @import { Task } from '../types.js' */
/** @typedef {(path:string) => Promise<{task:Task}>} ReadTask */
/** @param {ReadTask} api @param {string} id */
async function loadTask(api, id) {
  try {
    const { task } = await api('/tasks/' + encodeURIComponent(id));
    return { task, unavailable: false, retry: false };
  } catch (error) {
    unauthorized(error);
    return { task: null, unavailable: true, retry: ![401, 403, 404].includes(error.status) };
  }
}
/**
 * @template T
 * @param {Map<string,T[]>} groups
 * @param {{api:ReadTask, current:()=>boolean, paint:(item:T, result: Awaited<ReturnType<typeof loadTask>>) => void}} options
 */
export async function refreshTaskGroups(groups, { api, current, paint }) {
  const entries = [...groups];
  let complete = true;
  for (let i = 0; i < entries.length; i += 4) {
    if (!current()) return false;
    const results = await Promise.all(
      entries.slice(i, i + 4).map(async ([id, cards]) => {
        const result = await loadTask(api, id);
        if (!current()) return false;
        for (const card of cards) paint(card, result);
        return !result.retry;
      }),
    );
    if (results.includes(false)) complete = false;
  }
  return complete && current();
}
/** @param {boolean} force */
function taskGroups(force) {
  /** @type {Map<string, HTMLElement[]>} */
  const groups = new Map();
  const selector = '.task-card[data-task-id]' + (force ? '' : ':not([data-loaded])');
  for (const card of document.querySelectorAll(selector)) {
    if (!(card instanceof HTMLElement) || !card.dataset.taskId) continue;
    const id = card.dataset.taskId;
    const group = groups.get(id);
    if (group) group.push(card);
    else groups.set(id, [card]);
  }
  return groups;
}
/** @param {ReadTask} api @param {(element:HTMLElement, result: Awaited<ReturnType<typeof loadTask>>) => void} paint */
export function createTaskRefresh(api, paint) {
  /** @type {string | null} */ let identity = null;
  /** @type {Promise<boolean> | null} */ let running = null;
  let epoch = 0;
  /** @returns {Promise<boolean>} */
  async function refresh({ force = false } = {}) {
    if (!identity) return true;
    const generation = epoch;
    if (running) {
      await running;
      return generation === epoch && refresh({ force });
    }
    const run = refreshTaskGroups(taskGroups(force), {
      api,
      paint,
      current: () => generation === epoch,
    });
    running = run;
    try {
      return await run;
    } finally {
      if (running === run) running = null;
    }
  }
  return {
    refresh,
    /** @param {{ id: string } | null} value */
    setIdentity(value) {
      if (identity === (value?.id ?? null)) return;
      identity = value?.id || null;
      epoch++;
      running = null;
      for (const card of document.querySelectorAll('.task-card')) {
        if (card instanceof HTMLElement)
          paint(card, { task: null, unavailable: true, retry: true });
      }
    },
  };
}

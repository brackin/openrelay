// @ts-check
// Fetch once per task even when several messages link to it. A transient error
// must never change whether another card (e.g. a revoked offer) can be retried.
import { unauthorized } from '../shared/api-client.js';
/** @import { Task, TaskSummary } from '../types.js' */
/** @typedef {(path:string) => Promise<{task:Task}>} ReadTask */

/** @param {TaskSummary | Task} task */
export function validTask(task) {
  return (
    typeof task?.id === 'string' &&
    !!task.id &&
    Number.isSafeInteger(task.revision) &&
    task.revision > 0 &&
    typeof task.title === 'string' &&
    !!task.title &&
    ['open', 'accepted', 'blocked', 'done'].includes(task.status)
  );
}

/** @param {ReadTask} api @param {string} id */
export async function readTask(api, id) {
  const { task } = await api('/tasks/' + encodeURIComponent(id));
  if (!validTask(task) || task.id !== id) throw new Error('Couldn’t confirm this task. Try again.');
  return task;
}

/** @param {ReadTask} api @param {string} id @param {()=>boolean} current */
async function loadTask(api, id, current) {
  try {
    const task = await readTask(api, id);
    return { task, unavailable: false, retry: false };
  } catch (error) {
    if (current()) unauthorized(error);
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
        const result = await loadTask(api, id, current);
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
  /** @type {boolean | null} */ let queued = null;
  let epoch = 0;
  /** @param {number} generation */
  async function drain(generation) {
    const current = () => generation === epoch;
    try {
      let complete;
      do {
        const groups = taskGroups(queued === true);
        queued = null;
        complete = await refreshTaskGroups(groups, { api, paint, current });
      } while (current() && queued !== null);
      return complete && current();
    } finally {
      if (current()) running = null;
    }
  }
  return {
    // Merge arrivals during a read. A forced refresh must also revisit loaded cards.
    refresh({ force = false } = {}) {
      if (!identity) return Promise.resolve(true);
      queued = force || queued === true;
      running ??= drain(epoch);
      return running;
    },
    /** @param {{ id: string } | null} value */
    setIdentity(value) {
      if (identity === (value?.id ?? null)) return;
      identity = value?.id || null;
      epoch++;
      running = null;
      queued = null;
      for (const card of document.querySelectorAll('.task-card')) {
        if (card instanceof HTMLElement)
          paint(card, { task: null, unavailable: true, retry: true });
      }
    },
  };
}

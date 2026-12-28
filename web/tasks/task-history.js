// @ts-check
// Activity and its older pages stay closed until requested. Each revision has its own read.
import { el } from '../shared/dom.js';
import { ago } from '../shared/time.js';
import { button, prose } from './task-controls.js';
import { taskStatus, dueLabel } from './task-cards.js';
import { validTask } from './task-refresh.js';
/** @import {Tasks} from './tasks.js' */
/** @import {Task, TaskHistoryEntry} from '../types.js' */

/** What an Activity entry says its author did. @type {Record<string, string>} */
const HISTORY = {
  create: 'created the task',
  update: 'edited it',
  accept: 'picked it up',
  release: 'let it go',
  block: 'marked it blocked',
  unblock: 'unblocked it',
  complete: 'completed it',
  reopen: 'reopened it',
  archive: 'archived or restored it',
};
/** Fills `details` the first time it opens; after a failure it shows the error and loads again on the next opening. @param {HTMLDetailsElement} details @param {HTMLElement} into @param {()=>Promise<void>} load */
function lazily(details, into, load) {
  let started = false;
  /** @type {HTMLElement | undefined} */
  let failure;
  details.addEventListener('toggle', async () => {
    if (!details.open || started) return;
    started = true;
    failure?.remove();
    try {
      await load();
    } catch (error) {
      started = false;
      if (!details.isConnected) return;
      failure = el('p', { class: 'task-history-error', role: 'alert' }, error.message);
      into.append(failure);
    }
  });
}

/** @param {Tasks} tasks @param {string} taskId @param {TaskHistoryEntry} entry */
function historyRecord(tasks, taskId, entry) {
  const {
    directory: { personLabel, face },
    options: { api },
    store,
  } = tasks;
  const item = el('details', 'task-history-record'),
    summary = el('summary', 'task-history-item');
  const actor = entry.actor_id,
    line = el('span', 'task-history-line'),
    when = el(
      'time',
      {
        datetime: entry.created_at,
        title: new Date(entry.created_at).toLocaleString(),
      },
      ago(entry.created_at),
    );
  line.append(
    el('strong', { 'data-task-person': actor }, personLabel(actor)),
    ' ' + (HISTORY[entry.action] || String(entry.action || 'updated it').replaceAll('_', ' ')),
  );
  summary.append(face(actor), line, when);
  item.append(summary);
  lazily(item, item, async () => {
    const result = await api('/tasks/' + taskId + '/history/' + entry.revision);
    if (store !== tasks.store || !item.isConnected) return;
    const { task } = result;
    if (
      result.historical !== true ||
      !validTask(task) ||
      task.id !== taskId ||
      task.revision !== entry.revision
    )
      throw new Error('Couldn’t confirm this version. Reopen it to try again.');
    item.append(snapshot(task, personLabel));
  });
  return item;
}

/** @param {Task} task @param {(id:string)=>string} personLabel */
function snapshot(task, personLabel) {
  const box = el('div', 'task-history-snapshot');
  const facts = el('p', '', taskStatus(task));
  const owner = task.accepted_by || task.requested_to;
  if (owner) facts.append(' · ', el('span', { 'data-task-person': owner }, personLabel(owner)));
  else if (task.available_to_agents) facts.append(' · Any agent');
  if (task.due_at) facts.append(' · Due ' + dueLabel(task, { full: true }));
  box.append(el('strong', '', task.title), facts);
  if (task.description) box.append(prose(task.description, 'task-result-prose'));
  const outcome = task.result || task.blocked_reason;
  if (outcome) box.append(prose(outcome, 'task-result-prose'));
  return box;
}

/** Revision numbers decrease. A partial response must not hide earlier revisions.
 * @param {{ items:TaskHistoryEntry[], has_more:boolean, next_cursor:string }} page @param {string} after */
function validHistory({ items, has_more, next_cursor }, after) {
  if (!Array.isArray(items) || typeof has_more !== 'boolean') return false;
  let previous = after ? Number(after) : Infinity;
  for (const entry of items) {
    if (!Number.isSafeInteger(entry?.revision) || entry.revision < 1 || entry.revision >= previous)
      return false;
    previous = entry.revision;
  }
  return items.length ? next_cursor === String(previous) : !has_more;
}

/** @param {Tasks} tasks @param {string} taskId */
export function taskHistory(tasks, taskId) {
  const {
    store,
    options: { api },
  } = tasks;
  const history = el('details', 'task-history'),
    entries = el('div', 'task-history-items');
  const more = button('Show older activity', () => void older(), 'task-button task-history-more');
  const error = el('p', { class: 'task-history-error', role: 'alert' });
  let after = '';
  /** @param {TaskHistoryEntry[]} items */
  function appendActivity(items) {
    const rows = items.map((entry) => historyRecord(tasks, taskId, entry));
    entries.append(...rows);
    if (!entries.children.length) entries.append(el('p', '', 'No activity yet.'));
    // Only move keyboard focus if the reader is still on the control that requested this page.
    if (document.activeElement === more && history.open)
      rows[0]?.querySelector('summary')?.focus({ preventScroll: true });
  }

  async function load() {
    const query = new URLSearchParams({ limit: '30' });
    if (after) query.set('after', after);
    const page = await api('/tasks/' + taskId + '/history?' + query);
    if (store !== tasks.store || !history.isConnected) return;
    if (!validHistory(page, after))
      throw new Error('Couldn’t confirm the activity list. Try again.');
    appendActivity(page.items);
    if (page.has_more) {
      after = page.next_cursor;
      if (!more.isConnected) history.append(more);
    } else more.remove();
  }
  async function older() {
    if (more.ariaDisabled === 'true') return;
    more.ariaDisabled = 'true';
    error.remove();
    try {
      await load();
    } catch (reason) {
      error.textContent = reason.message;
      more.before(error);
    } finally {
      more.ariaDisabled = null;
    }
  }
  history.append(el('summary', '', 'Activity'), entries);
  lazily(history, entries, load);
  return history;
}

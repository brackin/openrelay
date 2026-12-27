// @ts-check
// The current list belongs to one identity and filter. Only changed task revisions need new rows.
import { $$, el, reconcileChildren } from '../shared/dom.js';
import { addPage, forwardPage } from '../shared/pages.js';
import { taskIcon } from './task-cards.js';
import { button, empty } from './task-controls.js';
import { refreshRowTime, taskRow } from './task-row.js';
/** @import { Task, TaskSummary } from '../types.js' */
/** @import { Tasks } from './tasks.js' */
/** @typedef {Map<string,TaskSummary>} Rows */
/** @typedef {{items:TaskSummary[], next_cursor:string, has_more:boolean}} TaskPage */
/** @typedef {'open' | 'done' | 'archived'} Filter */
/** The lists: each one's query and empty state. Archived opens from the end of Done. @type {Record<Filter, { label: string, query: Record<string, string>, empty: [string, string] }>} */
export const FILTERS = {
  open: {
    label: 'Open',
    query: { status: 'active' },
    empty: [
      'No open tasks',
      'Create a task here or turn a chat message into one. Assign it to yourself or an agent.',
    ],
  },
  done: {
    label: 'Done',
    query: { status: 'done' },
    empty: ['No finished tasks yet', 'Completed tasks and their results will appear here.'],
  },
  archived: {
    label: 'Archived',
    query: { archived: '1' },
    empty: ['No archived tasks', 'Archived tasks keep their result and links.'],
  },
};
/** Whether `after` is the moment someone picked up `before`. @param {Task | TaskSummary | undefined | null} before @param {Task | TaskSummary} after */
export const pickedUp = (before, after) =>
  Boolean(before && !before.accepted_by && after.accepted_by);

/** @param {Filter} filter @param {Rows} items @param {string | undefined} me
 * @returns {[string, TaskSummary[]][]} */
function groups(filter, items, me) {
  if (filter !== 'open') return [[FILTERS[filter].label, [...items.values()]]];
  /** @type {Record<string, TaskSummary[]>} */
  const buckets = { mine: [], accepted: [], blocked: [], open: [] };
  for (const task of items.values()) {
    const mine =
      me &&
      task.status !== 'done' &&
      (task.blocked_on === me ||
        task.accepted_by === me ||
        (task.status === 'open' && task.requested_to === me));
    buckets[mine ? 'mine' : task.status]?.push(task);
  }
  return [
    ['Needs you', buckets.mine],
    ['In progress', buckets.accepted],
    ['Blocked', buckets.blocked],
    ['Not started', buckets.open],
  ];
}

/**
 * Reject a broken page before replacing any of the visible list. A stale cursor
 * would otherwise keep a long refresh asking for the same page indefinitely.
 * @param {Rows} items @param {TaskPage} page @param {string | null} after
 */
export function addTasks(items, page, after) {
  if (!forwardPage(page, after ?? '0') || !page.items.every(validTask))
    throw new Error('Couldn’t load the complete task list. Try again.');
  addPage(items, page.items);
  return page.has_more ? page.next_cursor : null;
}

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

/** @param {HTMLElement | undefined} existing @param {string} name @param {number} size */
function groupHeading(existing, name, size) {
  if (!existing) {
    const heading = el('h2');
    heading.append(el('span', '', name), el('span', 'task-group-count', String(size)));
    return heading;
  }
  const count = existing.querySelector('.task-group-count');
  if (count && count.textContent !== String(size)) count.textContent = String(size);
  return existing;
}

/** @param {Tasks} tasks @param {Rows} items @param {Rows|null} before */
function sections({ view, filter, directory, selectedId, options }, items, before) {
  const groupsByName = new Map(
    [...$$('section.task-group', view.list)].map((group) => [group.dataset.group, group]),
  );
  const rows = new Map(
    [...$$('button.task-row', view.list)].map((row) => [row.dataset.taskRow, row]),
  );
  const grouped = groups(filter, items, directory.me());
  const rowOptions = { ...directory, selectedId, onNavigate: options.onNavigate };
  return grouped.flatMap(([label, entries]) => {
    if (!entries.length) return [];
    const group =
      groupsByName.get(label) ?? el('section', { class: 'task-group', 'data-group': label });
    const children = entries.map((task) => {
      const row = rows.get(task.id),
        prior = before?.get(task.id);
      if (row && prior?.revision === task.revision) {
        refreshRowTime(row, task);
        return row;
      }
      return taskRow(task, { ...rowOptions, claimed: pickedUp(prior, task) });
    });
    const heading = groupHeading(group.querySelector('h2') ?? undefined, label, entries.length);
    reconcileChildren(group, [heading, ...children]);
    return [group];
  });
}

/** @param {Tasks} tasks */
function listAction(tasks) {
  const { filter, cursor, view } = tasks;
  if (cursor)
    return (
      view.list.querySelector('button.task-load-more') ??
      button('Load more tasks', () => tasks.loadMore(), 'task-button task-load-more')
    );
  if (filter === 'done')
    return (
      view.list.querySelector('button.task-list-more') ??
      button('Archived tasks', () => tasks.choose('archived'), {
        className: 'task-list-more',
        symbol: 'arrow',
      })
    );
  return null;
}

/** @param {Tasks} tasks @param {Rows|null} before @returns {Element[]} */
function listContent(tasks, before) {
  const { filter, items, view } = tasks;
  /** @type {Element[]} */
  const content = tasks.pendingNotice();
  if (filter === 'archived')
    content.push(
      view.list.querySelector('button.task-list-back') ??
        button('Done tasks', () => tasks.choose('done'), {
          className: 'task-list-back',
          symbol: 'back',
        }),
    );
  if (!items) return content;

  const action = listAction(tasks);
  if (!items.size) {
    const [heading, hint] = FILTERS[filter].empty;
    return [
      ...content,
      empty(taskIcon(), el('h2', '', heading), el('p', '', hint), ...(action ? [action] : [])),
    ];
  }
  content.push(...sections(tasks, items, before));
  if (action) content.push(action);
  return content;
}

/** @param {Tasks} tasks @param {Rows | null} [before] */
export function renderTaskList(tasks, before = null) {
  const { list } = tasks.view;
  const scroll = list.scrollTop,
    focus = list.querySelector(':focus')?.getAttribute('data-task-row');
  reconcileChildren(list, listContent(tasks, before));
  list.scrollTop = scroll;
  if (focus && !list.contains(document.activeElement))
    [...$$('button.task-row', list)]
      .find((row) => row.dataset.taskRow === focus)
      ?.focus({ preventScroll: true });
}

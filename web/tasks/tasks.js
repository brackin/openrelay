// @ts-check
// Tasks coordinates navigation, the list, and reads for the signed-in identity.
import { $, $$, el } from '../shared/dom.js';
import { taskIcon as icon } from './task-cards.js';
import { rowOwner, taskRow } from './task-row.js';
import { taskDirectory } from './task-roster.js';
import { createTasksStore } from './tasks-store.js';
import { appendPage } from '../chat/paged-feed.js';
import { unauthorized } from '../shared/api-client.js';
import { button } from './task-controls.js';
import { TaskDialogs } from './task-dialogs.js';
import { renderTaskDetail } from './task-detail.js';
/** @import { Task, TaskSummary, Person, Message } from '../types.js' */
/** @import { DirectorySource } from './task-roster.js' */
/** @import { Api, ApiError } from '../shared/api-client.js' */
/** @import { Context } from './task-editor.js' */
/** @typedef {{items:TaskSummary[], next_cursor:string, has_more:boolean}} TaskPage */
/** @import {Click} from './task-controls.js' */
/** @typedef {ReturnType<typeof createTasksStore>} Store */
/** @param {...Node} children */
function empty(...children) {
  const node = el('div', 'tasks-empty');
  node.append(...children);
  return node;
}
/** @typedef {'open' | 'done' | 'archived'} Filter */
/** The lists: each one's query and empty state. Archived opens from the end of Done. @type {Record<Filter, { label: string, query: Record<string, string>, empty: [string, string] }>} */
const FILTERS = {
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
const pickedUp = (before, after) => Boolean(before && !before.accepted_by && after.accepted_by);

/** @param {Filter} filter @param {TaskSummary[]} items @param {string | undefined} me
 * @returns {[string, TaskSummary[]][]} */
function groups(filter, items, me) {
  if (filter !== 'open') return [[FILTERS[filter].label, items]];
  /** @type {Record<string, TaskSummary[]>} */
  const buckets = { mine: [], accepted: [], blocked: [], open: [] };
  for (const task of items) {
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

export class Tasks {
  /** @type {Filter} */ filter = 'open';
  /** @type {Store | null} */ store = null;
  /** @type {Task | null} */ current = null;
  /** @type {TaskSummary[] | null} */ items = null;
  /** @type {string | null} */ selectedId = null;
  /** @type {string | null} */ cursor = null;
  /** @type {Promise<boolean> | null} */ refreshing = null;
  request = 0;
  detailRequest = 0;
  directoryVersion = '';
  /**
   * @param {DirectorySource & { panel: HTMLElement, api: Api, onNavigate: (id: string | null) => void,
   *   onOpenNavigation: Click, onOpenMessage: (message: { id: string, thread_id: string }) => void, onPosted?: (message: Message|undefined) => void, onChange?: () => void }} options
   */
  constructor(options) {
    this.options = options;

    const { api, onNavigate, onPosted, onChange } = options;
    this.directory = taskDirectory(options, () => this.store?.identity);
    this.dialogs = new TaskDialogs({
      api,
      getStore: () => this.store,
      directory: this.directory,
      tell: (message, error) => this.tell(message, error),
      onConflict: () => void this.loadDetail(),
      onReviewed: () => void this.refresh(),
      onSaved: (response) => {
        this.tell('Saved');
        // A pre-save read can no longer satisfy the list or detail. Navigation refreshes both.
        this.refreshing = null;
        onPosted?.(response.message);
        if (response.task) {
          this.selectedId = response.task.id;
          this.current = response.task;
          onNavigate(this.selectedId);
          this.view.detail.querySelector('h2')?.focus({ preventScroll: true });
        } else void this.refresh();
        onChange?.();
      },
    });

    const { panel, onOpenNavigation } = options;
    this.view = {
      list: $('.tasks-list', panel),
      detail: $('.task-detail', panel),
      status: $('.tasks-status', panel),
      tabs: $$('button.tasks-tab', panel),
    };
    $('#tasks-open-nav', panel).addEventListener('click', onOpenNavigation);
    $('.tasks-new', panel).addEventListener('click', (event) =>
      this.openCreate({}, event.currentTarget),
    );
    for (const tab of this.view.tabs) {
      const filter = tab.dataset.filter;
      if (filter === 'open' || filter === 'done')
        tab.addEventListener('click', () => this.choose(filter));
    }
  }

  // Rows and cursors belong to one filter and identity, even if its next read fails.
  /** @param {Filter} next */
  resetList(next) {
    this.request++;
    this.refreshing = this.cursor = this.selectedId = this.current = null;
    this.items = null;
    this.filter = next;
    this.tell();
  }
  /** @param {Filter} next */
  choose(next) {
    this.resetList(next);
    this.options.onNavigate(null);
  }
  // A deep link can render before the directory. Keep focus, scroll and expanded activity intact.
  refreshPeople() {
    const version = this.directory.version();
    // A channel can gain a member without any directory entry changing.
    this.dialogs.refreshPeople();
    if (version === this.directoryVersion) return;
    this.directoryVersion = version;
    if (!this.options.panel.hidden) this.refreshLabels();
  }
  refreshLabels() {
    const { face, who, personLabel } = this.directory;
    for (const node of this.options.panel.querySelectorAll('[data-task-face]'))
      node.replaceWith(face(node.getAttribute('data-task-face')));
    for (const node of this.view.detail.querySelectorAll('[data-task-person]'))
      node.textContent = personLabel(node.getAttribute('data-task-person'));
    const blocked = this.view.detail.querySelector('.task-outcome.is-blocked h3 span');
    if (blocked && this.current?.blocked_on)
      blocked.textContent = 'Needs input from ' + who(this.current.blocked_on);
    if (this.items) this.refreshOwners(this.items);
  }
  /** @param {TaskSummary[]} items */
  refreshOwners(items) {
    const byId = new Map(items.map((task) => [task.id, task]));
    for (const row of this.view.list.querySelectorAll('[data-task-row]')) {
      const task = byId.get(row.getAttribute('data-task-row') || '');
      const label = row.querySelector('.task-row-owner > span:last-child');
      if (task && label) label.textContent = rowOwner(task, this.directory).text;
    }
  }
  tell(message = '', error = false) {
    this.view.status.textContent = message;
    this.view.status.classList.toggle('is-error', error);
    this.view.status.classList.remove('is-fleeting');
    // Restart the fade on the next frame, so a repeated note shows again.
    if (message && !error)
      requestAnimationFrame(() => this.view.status.classList.add('is-fleeting'));
  }
  /** @param {ApiError} error */
  fail(error) {
    if (!unauthorized(error)) this.tell(error.message, true);
  }
  pendingNotice() {
    const pending = this.store?.pending();
    return pending
      ? [
          button(
            'review' in pending ? 'Review an incomplete save' : 'Finish an unconfirmed change',
            (event) => this.dialogs.openRetry(event.currentTarget),
            'task-draft-notice',
          ),
        ]
      : [];
  }

  appendListActions() {
    if (this.cursor)
      this.view.list.append(
        button('Load more tasks', () => void this.loadList(true), 'task-button task-load-more'),
      );
    else if (this.filter === 'done')
      (this.view.list.querySelector('.tasks-empty') ?? this.view.list).append(
        button('Archived tasks', () => this.choose('archived'), {
          className: 'task-list-more',
          symbol: 'arrow',
        }),
      );
  }
  selectTab() {
    const shown = this.filter === 'archived' ? 'done' : this.filter;
    for (const tab of this.view.tabs) {
      tab.classList.toggle('selected', tab.dataset.filter === shown);
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === shown));
    }
  }
  /** @param {Map<string,TaskSummary>} before */
  renderList(before) {
    this.selectTab();
    const view = {
      ...this.directory,
      selectedId: this.selectedId,
      onNavigate: this.options.onNavigate,
    };
    const scroll = this.view.list.scrollTop,
      focus = this.view.list.querySelector(':focus')?.getAttribute('data-task-row');
    let restoreFocus;
    this.view.list.replaceChildren(...this.pendingNotice());
    if (this.filter === 'archived')
      this.view.list.append(
        button('Done tasks', () => this.choose('done'), {
          className: 'task-list-back',
          symbol: 'back',
        }),
      );
    if (!this.items) return;
    if (!this.items.length) {
      const [heading, hint] = FILTERS[this.filter].empty;
      this.view.list.append(empty(icon(), el('h2', '', heading), el('p', '', hint)));
    }
    for (const [label, tasks] of groups(this.filter, this.items, this.directory.me())) {
      if (!tasks.length) continue;
      const group = el('section', 'task-group'),
        heading = el('h2');
      heading.append(el('span', '', label), el('span', 'task-group-count', String(tasks.length)));
      group.append(heading);
      for (const task of tasks) {
        const row = taskRow(task, { ...view, claimed: pickedUp(before.get(task.id), task) });
        if (task.id === focus) restoreFocus = row;
        group.append(row);
      }
      this.view.list.append(group);
    }
    this.appendListActions();
    this.view.list.scrollTop = scroll;
    restoreFocus?.focus({ preventScroll: true });
  }
  /** @param {TaskPage} response @param {boolean} more */
  displayPage(response, more) {
    if (!this.items) this.tell();
    const before = new Map((this.items ?? []).map((task) => [task.id, task]));
    this.items = more && this.items ? appendPage(this.items, response.items) : response.items;
    this.cursor = response.has_more ? response.next_cursor : null;

    this.renderList(before);
  }
  /** Reads one page, then more until `atLeast` tasks are read. @param {string | null} after @param {number} atLeast */
  async readTasks(after, atLeast) {
    const query = new URLSearchParams({ limit: '50', ...FILTERS[this.filter].query });
    if (after) query.set('after', after);
    /** @type {TaskSummary[]} */ let items = [];
    /** @type {TaskPage} */
    let page;
    do {
      page = await this.options.api('/tasks?' + query);
      items = appendPage(items, page.items);
      query.set('after', page.next_cursor);
    } while (page.has_more && items.length < atLeast);
    return { ...page, items };
  }
  async loadList(more = false) {
    if (this.options.panel.hidden || !this.store) return true;
    const ticket = ++this.request;
    try {
      // A refresh reads as many tasks as are shown, so it keeps the pages Load more added.
      const response = await (more
        ? this.readTasks(this.cursor, 0)
        : this.readTasks(null, this.items?.length ?? 0));
      if (ticket === this.request) this.displayPage(response, more);
      return true;
    } catch (error) {
      if (ticket === this.request) this.fail(error);
      return false;
    }
  }
  /** @param {ApiError} error */
  detailFailure(error) {
    if (error.status === 403 || error.status === 404) {
      this.current = null;
      this.view.detail.replaceChildren(
        empty(
          el('h2', '', 'Task unavailable'),
          el('p', '', 'It may be private, or your access may have changed.'),
          button('Back to Tasks', () => this.options.onNavigate(null)),
        ),
      );
    } else this.fail(error);
  }
  async loadDetail() {
    if (this.options.panel.hidden || !this.selectedId || !this.store) return true;
    const id = this.selectedId,
      ticket = ++this.detailRequest;
    const isCurrent = () => this.selectedId === id && ticket === this.detailRequest;
    try {
      const { task } = await this.options.api('/tasks/' + id);
      if (!isCurrent()) return true;
      if (JSON.stringify(task) !== JSON.stringify(this.current)) {
        const claimed = this.current?.id === task.id && pickedUp(this.current, task);
        this.current = task;
        renderTaskDetail(this, claimed);
      }
      return true;
    } catch (error) {
      if (isCurrent()) this.detailFailure(error);
      return [403, 404].includes(error.status);
    }
  }
  refresh = async () => {
    if (this.options.panel.hidden || !this.store || document.hidden) return true;
    if (this.refreshing) return this.refreshing;
    const work = Promise.all([this.loadList(), this.loadDetail()]).then((results) =>
      results.every(Boolean),
    );
    this.refreshing = work;
    try {
      return await work;
    } finally {
      if (this.refreshing === work) this.refreshing = null;
    }
  };

  /** @param {Context} [context] @param {EventTarget | null} [source] */
  openCreate(context = {}, source = null) {
    this.dialogs.openEditor(null, context, source);
  }
  /** @param {Person|null} value */
  setIdentity(value) {
    this.reset();
    if (value?.id) this.store = createTasksStore({ api: this.options.api, identity: value });
  }
  // The list is already live. Keep its pagination, focus and scroll position; closing a task from
  // its panel returns focus to its row.
  /** @param {boolean} closing */
  moveSelection(closing) {
    for (const row of $$('[data-task-row]', this.view.list)) {
      const selected = row.dataset.taskRow === this.selectedId;
      if (row.classList.contains('selected') === selected) continue;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-current', String(selected));
      if (closing) row.focus({ preventScroll: true });
    }
  }
  /** @param {string | null} [id] */
  show(id = null) {
    const changed = this.selectedId !== id;
    const movingWithinList = !this.options.panel.hidden && changed;
    const closing = id === null && this.view.detail.contains(document.activeElement);

    this.options.panel.hidden = false;
    this.selectedId = id;
    if (changed) {
      this.current = null;
      this.view.detail.scrollTop = 0;
    }
    renderTaskDetail(this);
    if (movingWithinList) {
      this.refreshing = null;
      this.moveSelection(closing);
      // A pending refresh for another task must never hold up this selection.
      void this.loadDetail();
      return;
    }
    this.renderList(new Map());
    void this.refresh();
  }
  hide() {
    this.refreshing = null;

    this.request++;
    this.detailRequest++;
    this.options.panel.hidden = true;
  }
  reset() {
    this.store?.invalidate();
    this.directoryVersion = '';
    this.resetList('open');
    this.detailRequest++;
    this.store = null;
    this.dialogs.reset();
    this.options.panel.hidden = true;
    this.view.list.replaceChildren();
    this.view.detail.replaceChildren();
  }
}

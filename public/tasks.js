// @ts-check
// Tasks coordinates navigation, the list, and reads for the signed-in identity.
import { el } from './dom.js';
import { taskIcon as icon, taskOwnerSymbol } from './task-cards.js';
import { rowOwner, taskRow } from './task-row.js';
import { profileIcon } from './conversation-view.js';
import { createTasksStore } from './tasks-store.js';
import { appendPage } from './paged-feed.js';
import { unauthorized } from './api-client.js';
import { button, iconButton } from './task-controls.js';
import { createTaskDialogs } from './task-dialogs.js';
import { createTaskDetail } from './task-detail.js';
/** @import {Task} from './task-actions.js' */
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
/** Whether `after` is the moment someone picked up `before`. @param {Task | undefined | null} before @param {Task} after */
const pickedUp = (before, after) => Boolean(before && !before.accepted_by && after.accepted_by);
/**
 * @param {{ panel: HTMLElement, api: (path: string, options?: any) => Promise<any>, getPeople: () => Map<string, import('./types.js').Person>, directoryReady:()=>boolean, getThread: (id:string)=>any, onNavigate: (id: string | null) => void,
 *   onOpenNavigation: Click, onOpenMessage: (message: { id: string, thread_id: string }) => void, onPosted?: (message: any) => void, onChange?: () => void }} options
 */
export function createTasks({
  panel,
  api,
  getPeople,
  directoryReady,
  getThread,
  onNavigate,
  onOpenNavigation,
  onOpenMessage,
  onPosted = () => {},
  onChange = () => {},
}) {
  /** @type {Filter} */ let filter = 'open';
  /** @type {{ id: string, name?: string } | null} */ let identity = null;
  /** @type {Store | null} */ let store = null;
  /** @type {Task | null} */ let current = null;
  /** @type {Task[]} */ let items = [];
  /** @type {string | null} */ let selectedId = null,
    cursor = null;
  /** @type {Promise<boolean> | null} */ let refreshing = null;
  let visible = false,
    loaded = false,
    epoch = 0,
    request = 0,
    detailRequest = 0;
  const menu = iconButton('Open conversations', onOpenNavigation, {
    className: 'icon-button mobile-nav',
    symbol: 'menu',
  });
  menu.id = 'tasks-open-nav';
  menu.setAttribute('aria-controls', 'sidebar');
  menu.setAttribute('aria-expanded', 'false');
  const title = el('h1', '', 'Tasks'),
    header = el('header', 'tasks-heading');
  title.tabIndex = -1;
  // Rows and cursors belong to one filter and identity, even if its next read fails.
  /** @param {Filter} next */
  function resetList(next) {
    request++;
    refreshing = cursor = selectedId = current = null;
    loaded = false;
    items = [];
    filter = next;
    tell();
  }
  /** @param {Filter} next */
  function choose(next) {
    resetList(next);
    onNavigate(null);
  }
  // Open and Done switch like the Inbox's filters; Archived belongs to Done.
  const tabs = /** @type {Filter[]} */ (['open', 'done']).map((id) => {
    const tab = button(FILTERS[id].label, () => choose(id), 'tasks-tab');
    tab.dataset.filter = id;
    return tab;
  });
  const group = el('div', 'tasks-tabs', undefined, { role: 'group', 'aria-label': 'Task filters' });
  group.append(...tabs);
  header.append(
    menu,
    title,
    group,
    button('New task', (event) => openEditor(null, {}, event.currentTarget), {
      className: 'task-button task-primary tasks-new',
      symbol: 'plus',
    }),
  );
  const layout = el('div', 'tasks-layout'),
    list = el('div', 'tasks-list', undefined, { 'aria-label': 'Tasks' }),
    detail = el('aside', 'task-detail', undefined, { 'aria-label': 'Task details' });
  detail.hidden = true;
  layout.append(list, detail);
  const status = el('p', 'tasks-status', undefined, { role: 'status', 'aria-live': 'polite' });
  panel.replaceChildren(header, layout, status);
  const people = () =>
    directoryReady() ? [...getPeople().values()].filter((person) => Boolean(person.active)) : [];
  const name = (/** @type {string | null} */ id) =>
    (id && getPeople().get(id)?.name) ||
    (id === identity?.id && identity.name ? identity.name : id ? 'Team member' : 'Unassigned');
  // A person as the task pane and rows name them: "you" for me.
  const who = (/** @type {string | null} */ id) => (id && id === identity?.id ? 'you' : name(id));
  // Whether a task waits on me: blocked on me, asked of me, or mine and unfinished.
  const forMe = (/** @type {Task} */ task) =>
    Boolean(identity) &&
    task.status !== 'done' &&
    (task.blocked_on === identity?.id ||
      task.accepted_by === identity?.id ||
      (task.status === 'open' && task.requested_to === identity?.id));
  /** @param {string | null} id */
  const face = (id, available = false) => {
    if (!id) return taskOwnerSymbol(available);
    const person = getPeople().get(id);
    const node = person ? profileIcon(person, { images: true }) : taskOwnerSymbol();
    node.dataset.taskFace = id;
    node.setAttribute('aria-hidden', 'true');
    return node;
  };
  // A deep link can render before the directory. Keep focus, scroll and expanded activity intact.
  let directoryVersion = '';
  function refreshPeople() {
    const version = JSON.stringify(
      [...getPeople().values()].map(({ id, name, avatar, active }) => [id, name, avatar, active]),
    );
    // A channel can gain a member without any directory entry changing.
    dialogs.refreshPeople();
    if (version === directoryVersion) return;
    directoryVersion = version;
    if (!visible) return;
    refreshLabels();
  }
  function refreshLabels() {
    for (const node of panel.querySelectorAll('[data-task-face]'))
      node.replaceWith(face(node.getAttribute('data-task-face')));
    for (const node of detail.querySelectorAll('[data-task-person]')) {
      const label = who(node.getAttribute('data-task-person'));
      node.textContent = label.charAt(0).toUpperCase() + label.slice(1);
    }
    const blocked = detail.querySelector('.task-outcome.is-blocked h3 span');
    if (blocked && current?.blocked_on)
      blocked.textContent = 'Needs input from ' + who(current.blocked_on);
    const byId = new Map(items.map((task) => [task.id, task]));
    for (const row of list.querySelectorAll('[data-task-row]')) {
      const task = byId.get(row.getAttribute('data-task-row') || '');
      const label = row.querySelector('.task-row-owner > span:last-child');
      if (task && label) label.textContent = rowOwner(task, { name, who }).text;
    }
  }
  // A note shows briefly and fades; an error stays until the next one.
  const tell = (message = '', error = false) => {
    status.textContent = message;
    status.classList.toggle('is-error', error);
    status.classList.remove('is-fleeting');
    // Restart the fade on the next frame, so a repeated note shows again.
    if (message && !error) requestAnimationFrame(() => status.classList.add('is-fleeting'));
  };
  const fail = (error) => {
    if (!unauthorized(error)) tell(error.message, true);
  };
  const pendingNotice = () =>
    store?.pending()
      ? [
          button(
            'Finish an unconfirmed change',
            (event) => openRetry(event.currentTarget),
            'task-draft-notice',
          ),
        ]
      : [];

  const dialogs = createTaskDialogs({
    api,
    getStore: () => store,
    directory: { people, name, face, getThread, me: () => identity?.id },
    tell,
    onConflict: () => void loadDetail(),
    onSaved(response) {
      tell('Saved');
      // A pre-save read can no longer satisfy the list or detail. Navigation refreshes both.
      refreshing = null;
      onPosted(response.message);
      if (response.task) {
        selectedId = response.task.id;
        current = response.task;
        onNavigate(selectedId);
      } else void refresh();
      onChange();
    },
  });
  const { openEditor, openRetry } = dialogs;
  const showDetail = createTaskDetail({
    panel,
    detail,
    api,
    who,
    face,
    dialogs,
    onNavigate,
    onOpenMessage,
    pendingNotice,
    getEpoch: () => epoch,
  });
  const renderDetail = (claimed = false) => showDetail(selectedId, current, claimed);
  // The open list groups what waits on me first, then work under way, blocked work and work not
  // started; Done and Archived list theirs in one group.
  /** @returns {[string, Task[]][]} */
  function groups() {
    if (filter !== 'open') return [[FILTERS[filter].label, items]];
    const mine = items.filter(forMe),
      rest = items.filter((task) => !forMe(task));
    return [
      ['Needs you', mine],
      ['In progress', rest.filter((task) => task.status === 'accepted')],
      ['Blocked', rest.filter((task) => task.status === 'blocked')],
      ['Not started', rest.filter((task) => task.status === 'open')],
    ];
  }
  function appendListActions() {
    if (cursor)
      list.append(
        button('Load more tasks', () => void loadList(true), 'task-button task-load-more'),
      );
    else if (filter === 'done')
      (list.querySelector('.tasks-empty') ?? list).append(
        button('Archived tasks', () => choose('archived'), {
          className: 'task-list-more',
          symbol: 'arrow',
        }),
      );
  }
  function selectTab() {
    const shown = filter === 'archived' ? 'done' : filter;
    for (const tab of tabs) {
      tab.classList.toggle('selected', tab.dataset.filter === shown);
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === shown));
    }
  }
  function renderList(before) {
    selectTab();
    const view = { name, who, selectedId, onNavigate, face };
    const scroll = list.scrollTop,
      focus = list.querySelector(':focus')?.getAttribute('data-task-row'),
      rows = new Map();
    list.replaceChildren(...pendingNotice());
    if (filter === 'archived')
      list.append(
        button('Done tasks', () => choose('done'), { className: 'task-list-back', symbol: 'back' }),
      );
    if (!loaded) return;
    if (!items.length) {
      const [heading, hint] = FILTERS[filter].empty;
      list.append(empty(icon(), el('h2', '', heading), el('p', '', hint)));
    }
    for (const [label, tasks] of groups()) {
      if (!tasks.length) continue;
      const group = el('section', 'task-group'),
        heading = el('h2');
      heading.append(el('span', '', label), el('span', 'task-group-count', String(tasks.length)));
      group.append(heading);
      for (const task of tasks) {
        const row = taskRow(task, { ...view, claimed: pickedUp(before.get(task.id), task) });
        rows.set(task.id, row);
        group.append(row);
      }
      list.append(group);
    }
    appendListActions();
    list.scrollTop = scroll;
    rows.get(focus)?.focus({ preventScroll: true });
  }
  function displayPage(response, more) {
    const before = new Map(items.map((task) => [task.id, task]));
    items = more ? appendPage(items, response.items) : response.items;
    cursor = response.has_more ? response.next_cursor : null;
    if (!loaded) tell();
    loaded = true;
    renderList(before);
  }
  async function loadList(more = false) {
    if (!visible || !identity) return true;
    const ticket = ++request;
    const query = new URLSearchParams({ limit: '50', ...FILTERS[filter].query });
    if (more && cursor) query.set('after', cursor);
    try {
      const response = await api('/tasks?' + query);
      if (ticket !== request) return true;
      displayPage(response, more);
      return true;
    } catch (error) {
      if (ticket === request) fail(error);
      return false;
    }
  }
  function detailFailure(error) {
    if ([403, 404].includes(error.status)) {
      current = null;
      detail.replaceChildren(
        empty(
          el('h2', '', 'Task unavailable'),
          el('p', '', 'It may be private, or your access may have changed.'),
          button('Back to Tasks', () => onNavigate(null)),
        ),
      );
    } else fail(error);
  }
  async function loadDetail() {
    if (!visible || !selectedId || !identity) return true;
    const id = selectedId,
      ticket = ++detailRequest;
    const isCurrent = () => selectedId === id && ticket === detailRequest;
    try {
      const { task } = await api('/tasks/' + id);
      if (!isCurrent()) return true;
      if (JSON.stringify(task) !== JSON.stringify(current)) {
        const claimed = current?.id === task.id && pickedUp(current, task);
        current = task;
        renderDetail(claimed);
      }
      return true;
    } catch (error) {
      if (isCurrent()) detailFailure(error);
      return [403, 404].includes(error.status);
    }
  }
  async function refresh() {
    if (!visible || !identity || document.hidden) return true;
    if (refreshing) return refreshing;
    const work = Promise.all([loadList(), loadDetail()]).then((results) => results.every(Boolean));
    refreshing = work;
    try {
      return await work;
    } finally {
      if (refreshing === work) refreshing = null;
    }
  }
  return {
    /** @param {Record<string, any>} [context] @param {EventTarget | null} [source] */
    openCreate: (context = {}, source = null) => openEditor(null, context, source),
    refresh,
    refreshPeople,
    setIdentity(value) {
      directoryVersion = '';
      this.reset();
      if (!value?.id) return;
      identity = value;
      store = createTasksStore({ api, identity: value });
    },
    /** @param {string | null} [id] */
    show(id = null) {
      const changed = selectedId !== id;
      const movingWithinList = visible && changed;
      visible = true;
      panel.hidden = false;
      selectedId = id;
      if (changed) {
        current = null;
        detail.scrollTop = 0;
      }
      renderDetail();
      if (movingWithinList) {
        refreshing = null;
        // The list is already live. Keep its pagination, focus and scroll position.
        // A pending refresh for another task must never hold up this selection.
        for (const row of list.querySelectorAll('[data-task-row]')) {
          const selected = row.getAttribute('data-task-row') === id;
          if (row.classList.contains('selected') === selected) continue;
          row.classList.toggle('selected', selected);
          row.setAttribute('aria-current', String(selected));
        }
        void loadDetail();
        return;
      }
      renderList(new Map());
      void refresh();
    },
    hide() {
      refreshing = null;
      visible = false;
      request++;
      detailRequest++;
      panel.hidden = true;
    },
    reset() {
      store?.invalidate();
      epoch++;
      resetList('open');
      detailRequest++;
      visible = false;
      identity = store = null;
      dialogs.reset();
      panel.hidden = true;
      list.replaceChildren();
      detail.replaceChildren();
    },
  };
}

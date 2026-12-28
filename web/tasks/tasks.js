// @ts-check
// Tasks coordinates navigation, the list, and reads for the signed-in identity.
import { $, $$, el, returnFocus, setText } from '../shared/dom.js';
import { receivingLabel } from '../settings/agent-activity.js';
import { addTasks, FILTERS, pickedUp, renderTaskList } from './task-list.js';
import { readTask } from './task-refresh.js';
import { rowOwner } from './task-row.js';
import { taskDirectory } from './task-roster.js';
import { createTasksStore } from './tasks-store.js';
import { unauthorized } from '../shared/api-client.js';
import { button, empty } from './task-controls.js';
import { TaskDialogs } from './task-dialogs.js';
import { refreshTaskFollowUp, renderTaskDetail } from './task-detail.js';
/** @import { Task, Person, Message } from '../types.js' */
/** @import { DirectorySource } from './task-roster.js' */
/** @import { Api, ApiError } from '../shared/api-client.js' */
/** @import { Context } from './task-editor.js' */
/** @import {Filter, Rows} from './task-list.js' */
/** @import {Click} from './task-controls.js' */
/** @import {Receiving} from '../settings/agent-activity.js' */
/** @typedef {ReturnType<typeof createTasksStore>} Store */
export class Tasks {
  /** @type {Filter} */ filter = 'open';
  /** @type {Store | null} */ store = null;
  /** @type {Task | null} */ current = null;
  /** @type {Rows | null} */ items = null;
  /** @type {string | null} */ selectedId = null;
  /** @type {string | null} */ cursor = null;
  /** @type {{extend:boolean} | null} */ listRead = null;
  detailRequest = 0;
  directoryVersion = '';
  /**
   * @param {DirectorySource & { panel: HTMLElement, api: Api, onNavigate: (id: string | null) => void, receivingFor:(id:string)=>Receiving,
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
      onPendingChange: () => this.updateRetryNotices(),
      onSaved: (response) => {
        this.tell('Saved');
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
    this.listRead = this.cursor = this.selectedId = this.current = null;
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
    this.refreshReceiving();
  }
  // Only the owner can have a fresh observation. Update the link and action in
  // place so a late presence or directory read leaves Activity and focus intact.
  refreshReceiving() {
    const {
      current,
      options,
      view: { detail },
    } = this;
    if (!current?.requested_to || options.panel.hidden) return;
    const link = $('a.task-receiving', detail);
    if (!link) return;
    const status = options.receivingFor(current.requested_to);
    link.hidden = !status;
    setText(link, status ? receivingLabel(status) : '');
    const agent = status === 'manual' ? options.getPeople().get(current.requested_to) : undefined;
    refreshTaskFollowUp(detail, current, agent);
  }
  /** @param {Rows} byId */
  refreshOwners(byId) {
    for (const row of this.view.list.querySelectorAll('[data-task-row]')) {
      const task = byId.get(row.getAttribute('data-task-row') || '');
      const label = row.querySelector('.task-row-owner > span:last-child');
      if (task && label) label.textContent = rowOwner(task, this.directory).text;
    }
  }
  tell(message = '', error = false) {
    delete this.view.status.dataset.read;
    this.view.status.textContent = message;
    this.view.status.classList.toggle('is-error', error);
    this.view.status.classList.remove('is-fleeting');
    // Restart the fade on the next frame, so a repeated note shows again.
    if (message && !error)
      requestAnimationFrame(() => {
        if (!this.view.status.classList.contains('is-error'))
          this.view.status.classList.add('is-fleeting');
      });
  }
  /** @param {'list'|'detail'} source */
  clearFailure(source) {
    if (this.view.status.dataset.read === source) this.tell();
  }
  /** @param {ApiError} error @param {'list'|'detail'} source */
  fail(error, source, extend = false) {
    if (unauthorized(error)) return;
    this.tell(error.message, true);
    this.view.status.dataset.read = source;
    const detail = source === 'detail';
    if (detail)
      this.view.detail
        .querySelector('.task-detail-loading')
        ?.replaceWith(empty(el('h2', '', 'Couldn’t open this task')));
    const retry = button(
      detail ? 'Retry loading task' : 'Retry loading tasks',
      async () => {
        retry.disabled = true;
        if (detail) await this.loadDetail();
        else await this.loadList(extend && !!this.cursor);
      },
      'task-retry',
    );
    this.view.status.append(' ', retry);
  }
  // A local retry can appear or be dismissed while offline, without a new list or revision.
  updateRetryNotices() {
    for (const notice of $$('.task-draft-notice', this.options.panel)) notice.remove();
    this.view.list.prepend(...this.pendingNotice());
    this.view.detail.querySelector('.task-history')?.before(...this.pendingNotice());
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

  selectTab() {
    const shown = this.filter === 'archived' ? 'done' : this.filter;
    for (const tab of this.view.tabs) {
      tab.classList.toggle('selected', tab.dataset.filter === shown);
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === shown));
    }
  }
  loadMore() {
    if (this.listRead) this.listRead.extend = true;
    else void this.loadList(true);
  }
  // A refresh supersedes a stale read but carries forward any request for the next page.
  async loadList(more = false) {
    if (this.options.panel.hidden || !this.store) return true;
    const read = { extend: more || !this.cursor || !!this.listRead?.extend };
    this.listRead = read;
    try {
      await this.readTasks(read, more);
      return true;
    } catch (error) {
      if (read !== this.listRead) return true;
      this.fail(error, 'list', read.extend);
      return false;
    } finally {
      if (read === this.listRead) this.listRead = null;
    }
  }

  /** Refresh the loaded range. If it ended on a full page, include the next arrival.
   * @param {{extend:boolean}} read @param {boolean} more */
  async readTasks(read, more) {
    const query = new URLSearchParams({ limit: '50', ...FILTERS[this.filter].query });
    const previous = this.items?.size ?? 0;
    const items = new Map(more ? this.items : null);
    let cursor = more ? this.cursor : null;
    do {
      if (cursor) query.set('after', cursor);
      const page = await this.options.api('/tasks?' + query);
      if (this.listRead !== read) return;
      cursor = addTasks(items, page, cursor);
    } while (cursor && items.size < previous + Number(read.extend));
    const before = this.items;
    this.clearFailure('list');
    this.items = items;
    this.cursor = cursor;
    renderTaskList(this, before);
  }
  /** @param {ApiError} error */
  detailFailure(error) {
    if (error.status === 403 || error.status === 404) {
      this.clearFailure('detail');
      this.current = null;
      this.view.detail.replaceChildren(
        empty(
          el('h2', '', 'Task unavailable'),
          el('p', '', 'It may be private, or your access may have changed.'),
          button('Back to Tasks', () => this.options.onNavigate(null)),
        ),
      );
    } else this.fail(error, 'detail');
  }
  /** @param {Task} task */
  showDetail(task) {
    this.clearFailure('detail');
    if (JSON.stringify(task) === JSON.stringify(this.current)) return;
    const claimed = this.current?.id === task.id && pickedUp(this.current, task);
    this.current = task;
    renderTaskDetail(this, claimed);
  }
  async loadDetail() {
    if (this.options.panel.hidden || !this.selectedId || !this.store) return true;
    const id = this.selectedId,
      ticket = ++this.detailRequest;
    const isCurrent = () => this.selectedId === id && ticket === this.detailRequest;
    try {
      const task = await readTask(this.options.api, id);
      if (!isCurrent()) return true;
      this.showDetail(task);
      return true;
    } catch (error) {
      if (!isCurrent()) return true;
      this.detailFailure(error);
      return [403, 404].includes(error.status);
    }
  }
  refresh = async () => {
    if (this.options.panel.hidden || !this.store || document.hidden) return true;
    const results = await Promise.all([this.loadList(), this.loadDetail()]);
    return results.every(Boolean);
  };

  /** @param {Context} [context] @param {EventTarget | null} [source] */
  openCreate(context = {}, source = null) {
    this.dialogs.openEditor(null, source, { context });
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
    // A task opened from chat, or since completed, can be outside the current list.
    if (closing) returnFocus($('h1', this.options.panel));
  }
  /** @param {string | null} [id] */
  show(id = null) {
    const changed = this.selectedId !== id;
    const movingWithinList = !this.options.panel.hidden && changed;
    const closing = id === null && this.view.detail.contains(document.activeElement);

    this.options.panel.hidden = false;
    this.selectedId = id;
    if (changed) {
      this.clearFailure('detail');
      this.current = null;
      this.view.detail.scrollTop = 0;
    }
    renderTaskDetail(this);
    if (movingWithinList) {
      this.moveSelection(closing);
      // A pending refresh for another task must never hold up this selection.
      void this.loadDetail();
      return;
    }
    this.selectTab();
    renderTaskList(this);
    void this.refresh();
  }
  hide() {
    this.listRead = null;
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

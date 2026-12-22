// @ts-check
// The task pane renders one revision. Load activity and its snapshots only on demand.
import { el, openrelayMark } from './dom.js';
import { taskIcon as icon, taskStatus, dueLabel, isOverdue, celebrate } from './task-cards.js';
import { ago } from './time.js';
import { ACTIONS, permits } from './task-actions.js';
import { button, iconButton } from './task-controls.js';
import { appendMessageText } from './message-formatting.js';
/** @import {Task, ActionName} from './task-actions.js' */
/** @param {string} value @param {string} className */
function prose(value, className) {
  const node = el('p', className);
  appendMessageText(node, value || '');
  return node;
}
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
const capital = (/** @type {string} */ text) => text.charAt(0).toUpperCase() + text.slice(1);
/** A highlighted outcome in the detail. @param {string} kind @param {string} heading @param {string} text */
function outcome(kind, heading, text) {
  const box = el('section', 'task-outcome ' + kind),
    title = el('h3');
  title.append(icon(kind === 'is-done' ? 'check' : 'alert'), el('span', '', heading));
  box.append(title, prose(text, 'task-result-prose'));
  return box;
}
/** Fills `details` the first time it opens; after a failure it shows the error and loads again on the next opening. @param {HTMLDetailsElement} details @param {HTMLElement} into */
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
      failure = el('p', 'task-history-error', error.message, { role: 'alert' });
      into.append(failure);
    }
  });
}

export function createTaskDetail({
  panel,
  detail,
  api,
  who,
  face,
  dialogs,
  onNavigate,
  onOpenMessage,
  pendingNotice,
  getStore,
}) {
  /** @param {string} taskId @param {Record<string, any>} entry @param {ReturnType<typeof import('./tasks-store.js').createTasksStore> | null} store */
  function historyRecord(taskId, entry, store) {
    const item = el('details', 'task-history-record'),
      summary = el('summary', 'task-history-item');
    const actor = entry.actor_id || entry.actor?.id,
      line = el('span', 'task-history-line'),
      when = el('time', '', ago(entry.created_at), {
        datetime: entry.created_at,
        title: new Date(entry.created_at).toLocaleString(),
      });
    line.append(
      el('strong', '', capital(who(actor)), { 'data-task-person': actor }),
      ' ' + (HISTORY[entry.action] || String(entry.action || 'updated it').replaceAll('_', ' ')),
    );
    summary.append(face(actor), line, when);
    item.append(summary);
    lazily(item, item, async () => {
      const { task: snapshot } = await api('/tasks/' + taskId + '/history/' + entry.revision);
      if (store !== getStore() || !item.isConnected) return;
      const record = el('div', 'task-history-snapshot'),
        text = snapshot.result || snapshot.blocked_reason || snapshot.description;
      record.append(
        el('p', '', taskStatus(snapshot)),
        ...(text ? [prose(text, 'task-result-prose')] : []),
      );
      item.append(record);
    });
    return item;
  }
  /** @param {string} taskId */
  function taskHistory(taskId) {
    const history = el('details', 'task-history'),
      entries = el('div', 'task-history-items');
    history.append(el('summary', '', 'Activity'), entries);
    lazily(history, entries, async () => {
      const store = getStore();
      entries.replaceChildren();
      const response = await api('/tasks/' + taskId + '/history?limit=30');
      if (store !== getStore() || !history.isConnected) return;
      for (const entry of response.items || []) {
        entries.append(historyRecord(taskId, entry, store));
      }
      if (!entries.children.length) entries.append(el('p', '', 'No activity yet.'));
    });
    return history;
  }
  /** @param {Task} task @returns {[string, string | null, string, string?]} */
  function ownerFact(task) {
    if (task.accepted_by) return ['Owner', task.accepted_by, capital(who(task.accepted_by))];
    if (task.available_to_agents) return ['Assigned to', null, 'Any agent can claim it'];
    if (!task.requested_to) return ['Assigned to', null, 'No one'];
    return ['Assigned to', task.requested_to, capital(who(task.requested_to)), 'Not accepted yet'];
  }
  /** @param {Task} task */
  function factRows(task) {
    const overdue = Boolean(task.due_at && isOverdue(task));
    /** @type {[string, string | null, string, string?][]} */
    const rows = [
      ownerFact(task),
      ['Requested by', task.requester_id, capital(who(task.requester_id))],
    ];
    if (task.due_at)
      rows.push(['Due', null, dueLabel(task, { full: true }), overdue ? 'Overdue' : '']);
    if (task.status === 'done' && task.completed_at)
      rows.push([
        'Finished',
        null,
        new Date(task.completed_at).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }),
        '',
      ]);
    return rows;
  }
  /** @param {Task} task @param {boolean} claimed */
  function taskFacts(task, claimed) {
    const facts = el('dl', 'task-facts');
    for (const [label, id, value, tag] of factRows(task)) {
      const dd = el('dd', label === 'Due' && tag ? 'is-overdue' : '');
      const text = el('span', '', value);
      if (id) text.dataset.taskPerson = id;
      if (label === 'Due' || label === 'Finished') dd.append(text);
      else {
        const person = el('span', 'task-fact-person');
        person.append(face(id, task.available_to_agents), text);
        dd.append(person);
      }
      if (tag) dd.append(el('span', 'task-fact-tag', tag));
      facts.append(el('dt', '', label), dd);
      if (claimed && label === 'Owner') {
        dd.append(el('span', 'task-claim-note', 'just picked this up', { role: 'status' }));
        celebrate(dd);
      }
    }
    return facts;
  }
  /** @param {Task | null} task @param {boolean} claimed */
  function detailHeading(task, claimed) {
    const head = el('header', 'task-detail-heading'),
      tools = el('div', 'task-detail-tools');
    const state = task
      ? el(
          'span',
          'task-state-label is-' +
            task.status +
            (task.archived ? ' is-archived' : '') +
            (task.status === 'open' && task.available_to_agents ? ' is-available' : ''),
          taskStatus(task),
        )
      : el('span', 'task-state-label', 'Task');
    if (claimed) celebrate(state);
    head.append(state, tools);
    if (task) {
      if (permits(task, 'edit'))
        tools.append(
          iconButton('Edit task', (event) => dialogs.openEditor(task, {}, event.currentTarget), {
            symbol: 'edit',
          }),
        );
      if (permits(task, 'archive'))
        tools.append(
          iconButton(
            ACTIONS.archive.label(task),
            (event) => dialogs.openAction('archive', event.currentTarget, { selected: task }),
            { symbol: task.archived ? 'restore' : 'archive' },
          ),
        );
    }
    tools.append(iconButton('Close task', () => onNavigate(null), { symbol: 'close' }));
    return head;
  }

  function progressActions(task) {
    const actions = el('div', 'task-actions');
    for (const action of /** @type {ActionName[]} */ (Object.keys(ACTIONS))) {
      const { label, style } = ACTIONS[action];
      if (action === 'edit' || action === 'archive') continue;
      if (permits(task, action))
        actions.append(
          button(
            label(task),
            (event) =>
              dialogs.openAction(action, event.currentTarget, {
                selected: task,
              }),
            style,
          ),
        );
    }

    return actions;
  }
  /** @param {Task} task @param {boolean} claimed */
  function taskBody(task, claimed) {
    const body = el('div', 'task-detail-body'),
      title = el('h2', '', task.title),
      actions = progressActions(task);
    title.tabIndex = -1;
    body.append(title);
    if (task.description) body.append(prose(task.description, 'task-description'));
    body.append(taskFacts(task, claimed));
    if (task.status === 'blocked')
      body.append(
        outcome(
          'is-blocked',
          task.blocked_on ? `Needs input from ${who(task.blocked_on)}` : 'Blocked',
          task.blocked_reason,
        ),
      );
    if (task.result && task.status === 'done')
      body.append(outcome('is-done', 'Result', task.result));
    if (actions.children.length) body.append(actions);
    if (task.source_message_id && task.thread_id) {
      const links = el('div', 'task-context-links');
      body.append(links);
      links.append(
        button(
          'Original discussion',
          () => onOpenMessage({ id: task.source_message_id, thread_id: task.thread_id }),
          { className: 'task-context-link', symbol: 'message' },
        ),
      );
    }
    body.append(...pendingNotice(), taskHistory(task.id));
    return body;
  }

  // The task pane: its status and the edit, archive and close buttons in the heading, then the
  // task, who it is with, any blocker or result, and the next step.
  /** @param {string|null} selectedId @param {Task|null} current @param {boolean} [claimed] */
  return function renderDetail(selectedId, current, claimed = false) {
    const scroll = detail.scrollTop;
    detail.hidden = !selectedId;
    panel.classList.toggle('has-task', Boolean(selectedId));
    if (!selectedId) {
      detail.replaceChildren();
      return;
    }
    detail.replaceChildren(detailHeading(current, claimed));
    if (!current) {
      const loading = el('p', 'task-detail-loading loading-label', 'Opening task…');
      loading.prepend(openrelayMark());
      detail.append(loading);
      return;
    }
    const body = taskBody(current, claimed);
    detail.append(body);
    detail.scrollTop = scroll;
  };
}

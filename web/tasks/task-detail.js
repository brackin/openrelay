// @ts-check
// The task pane renders one revision. Load activity and its snapshots only on demand.
import { $, el, openrelayMark, setText } from '../shared/dom.js';
import { checkLabel, manualCheck } from '../shared/manual-check.js';
import {
  taskIcon as icon,
  taskStatus,
  statusMark,
  dueLabel,
  isOverdue,
  celebrate,
} from './task-cards.js';
import { taskHistory } from './task-history.js';
import { ACTIONS, permits } from './task-actions.js';
import { button, iconButton, prose } from './task-controls.js';
/** @import {Tasks} from './tasks.js' */
/** @import {Person, Task} from '../types.js' */
/** @import {ActionName} from './task-actions.js' */
/** A highlighted outcome in the detail. @param {string} kind @param {string} heading @param {string} text */
function outcome(kind, heading, text) {
  const box = el('section', 'task-outcome ' + kind),
    title = el('h3');
  title.append(icon(kind === 'is-done' ? 'check' : 'alert'), el('span', '', heading));
  box.append(title, prose(text, 'task-result-prose'));
  return box;
}
/** Only an outstanding offer to a named person can carry a receiving observation.
 * @param {HTMLElement} row @param {Task} task */
function addReceiving(row, task) {
  if (!task.requested_to || task.archived || task.status !== 'open') return;
  row.append(
    el('a', {
      class: 'task-receiving',
      title: 'Open agent settings',
      href: '/agents.html#agent=' + encodeURIComponent(task.requested_to),
      hidden: '',
    }),
  );
}
/** Keep focus and any copy feedback as the directory refreshes. Only IDs
 * travel to the composer or into the check prompt.
 * @param {HTMLElement} detail @param {Task} task @param {Person|undefined} agent */
export function refreshTaskFollowUp(detail, task, agent) {
  const link = $('a.task-message', detail);
  const prompt = $('.task-check', detail);
  if (!agent?.active || agent.kind !== 'agent' || !permits(task, 'edit')) {
    link?.remove();
    prompt?.remove();
    return;
  }
  const label = 'Message ' + agent.name;
  if (link) {
    setText($('span', link), label);
    setText($('.task-check-label', prompt), checkLabel(agent.name));
    return;
  }
  const check = el('div', 'task-check');
  const { copy, input, result } = manualCheck(agent.id, { task: task.id });
  check.append(el('span', 'task-check-label', checkLabel(agent.name)), copy, input, result);
  const message = el('a', {
    class: 'task-button task-message',
    href: '/#' + new URLSearchParams({ dm: agent.id, aboutTask: task.id }),
  });
  message.append(icon('message'), el('span', '', label));
  $('.task-actions', detail).prepend(check, message);
}
/** @param {Tasks} tasks @param {Task} task @param {boolean} claimed */
function taskFacts(tasks, task, claimed) {
  const { personLabel, face } = tasks.directory;
  const facts = el('dl', 'task-facts');
  /** @param {string} label @param {HTMLElement} node */
  function add(label, node) {
    const dd = el('dd');
    dd.append(node);
    facts.append(el('dt', '', label), dd);
    return dd;
  }
  /** @param {string|null} id */
  function person(id, fallback = '') {
    const row = el('span', 'task-fact-person');
    const text = el('span', '', id ? personLabel(id) : fallback);
    if (id) text.dataset.taskPerson = id;
    row.append(face(id, task.available_to_agents), text);
    return row;
  }
  if (task.accepted_by) {
    const owner = add('Owner', person(task.accepted_by));
    if (claimed) {
      owner.append(el('span', { class: 'task-claim-note', role: 'status' }, 'just picked this up'));
      celebrate(owner);
    }
  } else if (task.requested_to || task.available_to_agents) {
    addReceiving(add('Offered to', person(task.requested_to, 'Any agent')), task);
  }
  add('Requested by', person(task.requester_id));
  if (task.due_at) {
    const due = add('Due', el('span', '', dueLabel(task, { full: true })));
    if (isOverdue(task)) {
      due.className = 'is-overdue';
      due.append(el('span', 'task-fact-tag', 'Overdue'));
    }
  }
  if (task.status === 'done' && task.completed_at) {
    const when = new Date(task.completed_at).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    add('Finished', el('span', '', when));
  }
  return facts;
}

/** @param {Tasks} tasks @param {Task|null} task @param {boolean} claimed */
function detailHeading(tasks, task, claimed) {
  const {
    dialogs,
    options: { onNavigate },
  } = tasks;
  const head = el('header', 'task-detail-heading'),
    tools = el('div', 'task-detail-tools');
  const close = () => onNavigate(null);
  const back = button('Tasks', close, {
    className: 'task-detail-back task-list-back',
    symbol: 'back',
  });
  back.setAttribute('aria-label', 'Back to Tasks');
  const state = el('span', 'task-state-label', task ? taskStatus(task) : 'Task');
  if (task) state.prepend(task.archived ? icon('archive') : statusMark(task, { decorative: true }));
  if (claimed) celebrate(state);
  head.append(back, state, tools);
  if (task) {
    if (permits(task, 'edit'))
      tools.append(
        iconButton('Edit task', (event) => dialogs.openEditor(task, event.currentTarget), 'edit'),
      );
    if (permits(task, 'archive'))
      tools.append(
        iconButton(
          ACTIONS.archive.label(task),
          (event) => dialogs.openAction('archive', event.currentTarget, { selected: task }),
          task.archived ? 'restore' : 'archive',
        ),
      );
  }
  const dismiss = iconButton('Close task', close, 'close');
  dismiss.classList.add('task-detail-close');
  tools.append(dismiss);
  return head;
}

/** @param {Tasks} tasks @param {Task} task */
function progressActions(tasks, task) {
  const actions = el('div', 'task-actions');
  for (const action of /** @type {ActionName[]} */ (Object.keys(ACTIONS))) {
    if (action === 'edit' || action === 'archive' || !permits(task, action)) continue;
    const { label, style } = ACTIONS[action];
    actions.append(
      button(
        label(task),
        (event) => tasks.dialogs.openAction(action, event.currentTarget, { selected: task }),
        style,
      ),
    );
  }
  if (task.status === 'open' && !task.accepted_by && permits(task, 'edit'))
    actions.append(
      button(task.requested_to ? 'Reassign' : 'Choose assignee', (event) =>
        tasks.dialogs.openEditor(task, event.currentTarget, { focus: 'assignee' }),
      ),
    );
  return actions;
}

/** @param {Tasks} tasks @param {Task} task @param {boolean} claimed */
function taskBody(tasks, task, claimed) {
  const {
    directory: { who },
    options: { onOpenMessage },
  } = tasks;
  const body = el('div', 'task-detail-body'),
    title = el('h2', '', task.title),
    actions = progressActions(tasks, task);
  title.tabIndex = -1;
  body.append(title);
  if (task.description) body.append(prose(task.description, 'task-description'));
  body.append(taskFacts(tasks, task, claimed));
  if (task.status === 'blocked')
    body.append(
      outcome(
        'is-blocked',
        task.blocked_on ? `Needs input from ${who(task.blocked_on)}` : 'Blocked',
        task.blocked_reason,
      ),
    );
  if (task.result && task.status === 'done') body.append(outcome('is-done', 'Result', task.result));
  const { source_message_id, thread_id } = task;
  if (source_message_id && thread_id) {
    actions.append(
      button('Original discussion', () => onOpenMessage({ id: source_message_id, thread_id }), {
        className: 'task-button task-quiet',
        symbol: 'message',
      }),
    );
  }
  if (actions.children.length) body.append(actions);
  body.append(...tasks.pendingNotice(), taskHistory(tasks, task.id));
  return body;
}

/** @param {Tasks} tasks */
export function renderTaskDetail(tasks, claimed = false) {
  const {
    selectedId,
    current,
    view: { detail },
    options: { panel },
  } = tasks;
  const scroll = detail.scrollTop;
  const focusBack =
    tasks.view.list.contains(document.activeElement) ||
    detail.querySelector('.task-detail-back:focus');
  detail.hidden = !selectedId;
  panel.classList.toggle('has-task', Boolean(selectedId));
  if (!selectedId) {
    detail.replaceChildren();
    return;
  }
  detail.replaceChildren(detailHeading(tasks, current, claimed));
  // When the list leaves the screen, its Back button takes focus while the task loads.
  // Desktop keeps focus on the row so the next task remains one keystroke away.
  if (focusBack) $('button.task-detail-back', detail).focus({ preventScroll: true });
  if (!current) {
    const loading = el('p', 'task-detail-loading loading-label', 'Opening task…');
    loading.prepend(openrelayMark());
    detail.append(loading);
    return;
  }
  const body = taskBody(tasks, current, claimed);
  detail.append(body);
  tasks.refreshReceiving();
  detail.scrollTop = scroll;
}

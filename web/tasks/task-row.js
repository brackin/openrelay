// @ts-check
// Task list rows show the current owner or blocker, a deadline and a short result.
import { el, button as domButton } from '../shared/dom.js';
import { celebrate, dueLabel, isOverdue, statusMark } from './task-cards.js';
import { ago } from '../shared/time.js';
/** @import {Task} from './task-actions.js' */
/** @param {Task} task @param {{name:(id:string|null)=>string,who:(id:string|null)=>string}} directory */
export function rowOwner(task, { name, who }) {
  if (task.status === 'blocked' && task.blocked_on)
    return { id: task.blocked_on, text: `Needs ${who(task.blocked_on)}` };
  if (task.accepted_by) return { id: task.accepted_by, text: name(task.accepted_by) };
  if (task.available_to_agents) return { id: null, text: 'Any agent' };
  if (task.requested_to) return { id: task.requested_to, text: name(task.requested_to) };
  return { id: null, text: 'Unassigned' };
}
/** @param {Task} task @param {{selectedId:string|null,claimed:boolean,onNavigate:(id:string)=>void,
 * face:(id:string|null,available?:boolean)=>HTMLElement, name:(id:string|null)=>string,who:(id:string|null)=>string}} view */
export function taskRow(task, view) {
  const { selectedId, onNavigate, face, claimed } = view;
  const row = domButton(
    '',
    {
      class: 'task-row' + (selectedId === task.id ? ' selected' : ''),
      'aria-current': String(selectedId === task.id),
    },
    () => onNavigate(task.id),
  );
  const owner = rowOwner(task, view),
    meta = el('span', 'task-row-meta');
  if (task.due_at && task.status !== 'done')
    meta.append(
      el('span', 'task-row-due' + (isOverdue(task) ? ' is-overdue' : ''), `Due ${dueLabel(task)}`),
    );
  else if (task.status === 'done' && task.completed_at)
    meta.append(el('span', 'task-row-due', ago(task.completed_at)));
  const who = el('span', 'task-row-owner');
  who.append(face(owner.id, task.available_to_agents), el('span', '', owner.text));
  meta.append(who);
  row.dataset.taskRow = task.id;
  if (claimed) celebrate(row);
  const text = el('span', 'task-row-text'),
    excerpt = { done: task.result_excerpt, blocked: task.blocked_reason_excerpt }[task.status];
  text.append(el('strong', 'task-row-title', task.title));
  // The detail reads it out in full; here it is a glance, so the row's name stays its title.
  if (excerpt)
    text.append(el('span', { class: 'task-row-excerpt', 'aria-hidden': 'true' }, excerpt));
  row.classList.toggle('has-excerpt', Boolean(excerpt));
  row.append(statusMark(task), text, meta);
  return row;
}

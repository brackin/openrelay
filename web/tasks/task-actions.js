// @ts-check
// Both the detail pane and conflict review use these rules. The server enforces permissions.
/** @typedef {{ id: string } & Record<string, any>} Task A task as the API returns it. */
/**
 * What a task offers its viewer, in the pane's order: each action's button, dialog title, style and the
 * statuses it may leave. An action that needs words asks for them in `text`; the others explain
 * themselves in `note`. Edit and archive sit in the pane's heading, the rest under the task.
 * @typedef {{ label: (task: any) => string, title?: (task: any, archived: boolean) => string, style?: string, from?: string[],
 *   text?: { label: string, max: number, placeholder: string }, note?: string }} Action
 * @type {Record<'accept' | 'complete' | 'unblock' | 'release' | 'reopen' | 'edit' | 'archive', Action>}
 */
export const ACTIONS = {
  accept: {
    label: (task) => (task.available_to_agents ? 'Claim task' : 'Accept task'),
    style: 'task-button task-primary',
    note: 'You’ll be recorded as the owner of this task.',
  },
  complete: {
    label: () => 'Complete with result',
    style: 'task-button task-primary',
    from: ['accepted', 'blocked'],
    text: {
      label: 'Result',
      max: 12000,
      placeholder: 'What was done? Add the outcome or a link to it.',
    },
  },
  unblock: {
    label: () => 'Unblock',
    title: () => 'Unblock task',
    from: ['blocked'],
    note: 'The task keeps its original context and history.',
  },
  release: {
    label: () => 'Release',
    title: () => 'Release task',
    style: 'task-button task-quiet',
    from: ['accepted', 'blocked'],
    note: 'The task returns to Open. Its history and context stay attached.',
  },
  reopen: {
    label: () => 'Reopen',
    title: () => 'Reopen task',
    from: ['done'],
    note: 'The task keeps its original context and history.',
  },
  edit: { label: () => 'Edit task' },
  archive: {
    label: (task) => (task.archived ? 'Restore task' : 'Archive'),
    title: (_task, archived) => (archived ? 'Archive task' : 'Restore task'),
    style: 'task-button task-quiet',
    note: 'The record and its result remain available through existing links.',
  },
};
/** @typedef {keyof typeof ACTIONS} ActionName */
/**
 * Whether an unarchived task lets its viewer take an action other than archiving; a progress
 * action applies from statuses.
 * @param {Task} task @param {ActionName} action @param {string[]} statuses
 */
function activePermits(task, action, statuses) {
  const rights = task.permissions || {};
  if (action === 'edit') return rights.manage;
  if (action === 'accept') return rights.accept && task.status === 'open';
  return rights.progress && statuses.includes(task.status);
}
/**
 * A retried archive change must still move the task to the requested state.
 * @param {Task} task @param {ActionName} action @param {{ archived?: boolean }} [scope]
 */
export function permits(task, action, { archived = !task.archived } = {}) {
  if (action === 'archive') return task.permissions?.manage && Boolean(task.archived) !== archived;
  return !task.archived && activePermits(task, action, ACTIONS[action].from || []);
}

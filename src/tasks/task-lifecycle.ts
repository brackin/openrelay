// The task lifecycle: the right each change needs, how it moves the task, and applying one change.
import type { Principal } from '../types';
import { expectRevision, fail, failRevision, id } from '../security';
import { receiverWrite } from '../operations';
import type { SignedIn } from '../operations';
import { guardTurn } from '../delivery/turns';
import { run } from '../db';
import {
  bounded,
  due,
  isAvailable,
  optionalId,
  permissions,
  requireTask,
  taskFields,
  timezone,
  type Right,
  type Task,
} from './task-records';
import {
  postEvent,
  withdrawNotices,
  receipt,
  recordOperation,
  replay,
  validateContext,
  validateTarget,
  type Written,
  type TaskEvent,
} from './task-writes';
import { digest, type Action, type Body } from './task-requests';

// The lifecycle: each change names the right it needs and how it moves the task. Changes of status are
// refused from any status they do not leave; the transaction then checks the people it names.
/** Who makes a change, and when. */
type Act = { actor: Principal; now: string };
type Rule<A extends Action> = {
  right: Right;
  apply(task: Task, input: Body<A>, act: Act): Task;
  /** The field naming a person this change asks to take part. */
  names?(input: Body<A>): 'requested_to' | 'blocked_on' | null;
  /** The event, when the change asks for someone's attention. */
  notify?(task: Task, current: Task): TaskEvent | null;
};
function invalidTransition(message: string): never {
  fail(409, 'invalid_task_transition', message);
}

/** A task is offered to any agent or requested from one person, never both. */
export function requireOneAudience(task: Pick<Task, 'available_to_agents' | 'requested_to'>) {
  if (task.available_to_agents && task.requested_to !== null)
    fail(400, 'invalid_field', 'Choose either available_to_agents or requested_to, not both.');
}
/** Who an edit offers the task to. Neither changes once someone has accepted it. */
function assignment(current: Task, input: Body<'update'>) {
  const requested_to =
    input.requested_to === undefined
      ? current.requested_to
      : optionalId(input.requested_to, 'requested_to');
  if (requested_to !== current.requested_to && current.status !== 'open')
    fail(
      409,
      'task_already_accepted',
      'Release the current owner before assigning this task to someone else.',
    );
  const available_to_agents = Number(input.available_to_agents ?? current.available_to_agents);
  if (available_to_agents !== current.available_to_agents && current.status !== 'open')
    fail(
      409,
      'task_already_accepted',
      'Release the current owner before changing who can claim this task.',
    );
  return { requested_to, available_to_agents };
}
/** An edit's deadline. Clearing due_at clears its time zone, and a time zone needs a deadline. */
function deadline(current: Task, input: Body<'update'>) {
  let { due_at, due_timezone } = current;
  if (input.due_at !== undefined) {
    due_at = due(input.due_at);
    if (due_at === null) due_timezone = null;
  }
  if (input.due_timezone !== undefined) due_timezone = timezone(input.due_timezone);
  if (due_timezone !== null && due_at === null)
    fail(400, 'invalid_field', 'A timezone requires a deadline.');
  return { due_at, due_timezone };
}
function edit(current: Task, input: Body<'update'>): Task {
  const assigned = { ...current, ...assignment(current, input) };
  requireOneAudience(assigned);
  return {
    ...assigned,
    title: input.title?.trim() ?? current.title,
    description: input.description ?? current.description,
    ...deadline(current, input),
  };
}
const unblocked = { blocked_reason: '', blocked_on: null };
const unowned = { status: 'open', accepted_by: null, accepted_at: null } as const;
const lifecycle: { [A in Action]: Rule<A> } = {
  update: {
    right: 'manage',
    apply: edit,
    names: (input) => (input.requested_to === undefined ? null : 'requested_to'),
    notify: (task, current) => (task.requested_to === current.requested_to ? null : 'assigned'),
  },
  accept: {
    right: 'accept',
    apply: (task, _input, { actor, now }) => ({
      ...task,
      status: 'accepted',
      accepted_by: actor.id,
      accepted_at: now,
    }),
  },
  release: {
    right: 'progress',
    apply(task) {
      if (task.status !== 'accepted' && task.status !== 'blocked')
        invalidTransition('Only an accepted or blocked task can be released.');
      return { ...task, ...unowned, requested_to: null, ...unblocked };
    },
  },
  block: {
    right: 'progress',
    names: () => 'blocked_on',
    notify: () => 'blocked',
    apply(task, input) {
      if (task.status !== 'accepted' && task.status !== 'blocked')
        invalidTransition('Accept the task before recording a blocker.');
      return {
        ...task,
        status: 'blocked',
        blocked_reason: input.reason.trim(),
        blocked_on: optionalId(input.blocked_on, 'blocked_on'),
      };
    },
  },
  unblock: {
    right: 'progress',
    apply(task) {
      if (task.status !== 'blocked') invalidTransition('This task is not blocked.');
      return { ...task, status: 'accepted', ...unblocked };
    },
  },
  complete: {
    right: 'progress',
    notify: () => 'completed',
    apply(task, input, { now }) {
      if (task.status === 'done') invalidTransition('This task is already complete.');
      return {
        ...task,
        result: input.result.trim(),
        status: 'done',
        completed_at: now,
        ...unblocked,
      };
    },
  },
  // An unaccepted task never recorded accepted_at, so reopening it as open keeps that null.
  reopen: {
    right: 'progress',
    apply(task) {
      if (task.status !== 'done') invalidTransition('Only a completed task can be reopened.');
      return {
        ...task,
        ...(task.accepted_by === null
          ? unowned
          : ({ status: 'accepted', accepted_by: task.accepted_by } as const)),
        result: '',
        completed_at: null,
      };
    },
  },
  archive: {
    right: 'manage',
    apply: (task, input) => ({ ...task, archived: Number(input.archived) }),
  },
};

/** A claim that lost the race says so plainly: the task belongs to whoever accepted it, and nobody else works on it. */
function refuseTaken(current: Task, principal: Principal) {
  if (current.accepted_by !== null && current.accepted_by !== principal.id)
    fail(
      409,
      'task_already_accepted',
      'Someone else already picked up this task, so it is theirs: do not work on it. Read the task to see who owns it.',
    );
}
// Check the version and rights on the exact row held by the write transaction.
function requireChange<A extends Action>(
  current: Task,
  principal: Principal,
  { action, input }: { action: A; input: Body<A> },
) {
  if (action === 'accept') refuseTaken(current, principal);
  expectRevision(input.expected_revision, current.revision, () =>
    failRevision(
      'task_conflict',
      'This task changed. Read the latest version before trying again.',
      current.revision,
    ),
  );
  if (current.archived && action !== 'archive')
    fail(409, 'task_archived', 'Unarchive this task before changing it.');
  if (!permissions(current, principal)[lifecycle[action].right])
    fail(
      403,
      'task_permission_required',
      'Only the requested person can accept; only the accepted owner or human manager can update progress.',
    );
}

// Publication and withdrawal are part of the same commit as the transition.
function updateNotices(written: Written, current: Task, notice: TaskEvent | null | undefined) {
  const { task } = written;
  const wasAvailable = isAvailable(current);
  const available = isAvailable(task);
  if (available && !wasAvailable) postEvent(written, 'available');
  else if (notice) postEvent(written, notice);
  if (wasAvailable && !available) withdrawNotices(written, 'available');
  withdrawReplacedNotices(written, current, notice);
}

function withdrawReplacedNotices(
  written: Written,
  current: Task,
  notice: TaskEvent | null | undefined,
) {
  const { task } = written;
  if (
    current.requested_to !== null &&
    (task.archived || task.requested_to !== current.requested_to || task.status === 'done')
  )
    withdrawNotices(written, 'assigned');
  if (
    current.blocked_on !== null &&
    (task.archived || task.blocked_on !== current.blocked_on || notice === 'blocked')
  )
    withdrawNotices(written, 'blocked');
}

/** Applies one change to an existing task under its lifecycle rule. */
type Change<A extends Action> = {
  params: { id: string };
  query: { compact: boolean };
  body: Body<A>;
  key: string;
};
export async function change<A extends Action>(
  c: SignedIn,
  action: A,
  { params, query: { compact }, body: input, key }: Change<A>,
) {
  const { env, p: principal } = c;
  const rule: Rule<A> = lifecycle[action];
  const op = { id: id('top'), key, digest: digest(c, input) };
  const committed = receiverWrite(c, () => {
    const earlier = replay(c, op);
    if (earlier !== null) return earlier;
    // Read the task after the body: nothing else runs between this read and the commit.
    const current = requireTask(env, principal, params.id);
    const turn = c.request.headers.get('X-OpenRelay-Turn');
    if (turn !== null) guardTurn(env.DB, principal.id, turn);
    requireChange(current, principal, { action, input });
    const now = new Date().toISOString();
    let task = rule.apply(current, input, { actor: principal, now });
    const changed = taskFields.some((key) => task[key] !== current[key]);
    if (changed)
      task = { ...task, revision: current.revision + 1, updated_at: now, updated_by: principal.id };
    bounded(task);
    const written = { env, principal, task, op },
      named = rule.names?.(input),
      notice = rule.notify?.(task, current);
    if (named) validateTarget(written, named);
    validateContext(written, action === 'accept' ? 'acceptor' : 'editor');
    recordOperation(written, changed, action);
    const outcome = { operationId: op.id, task, changed, replayed: false };
    if (!changed) return outcome;
    const keys = taskFields.filter((key) => key !== 'id');
    run(
      env.DB,
      `UPDATE workspace_tasks SET ${keys.map((key) => key + '=?').join(',')} WHERE id=?`,
      ...keys.map((key) => task[key]),
      task.id,
    );
    updateNotices(written, current, notice);
    return outcome;
  });
  return receipt(c, compact, committed);
}

// The task lifecycle: the right each change needs, how it moves the task, and applying one change.
import type { Principal } from '../types';
import { expectRevision, fail, id } from '../security';
import type { SignedIn } from '../operations';
import { run, tx } from '../db';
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
  type Status,
  type Task,
} from './task-records';
import {
  postAvailable,
  postEvent,
  withdrawOffer,
  receipt,
  recordOperation,
  replay,
  validateContext,
  validateTarget,
  type Alert,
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
  /** The event and its recipient, when the change asks for someone's attention. */
  notify?(task: Task, current: Task): Alert<string | null> | null;
};
const inStatus = <S extends Status>(
  task: Task,
  statuses: readonly S[],
): task is Task & { status: S } => statuses.some((status) => status === task.status);
const from =
  <S extends Status, I>(
    statuses: readonly S[],
    refusal: string,
    apply: (task: Task & { status: S }, input: I, act: Act) => Task,
  ) =>
  (task: Task, input: I, act: Act) => {
    if (!inStatus(task, statuses)) fail(409, 'invalid_task_transition', refusal);
    return apply(task, input, act);
  };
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
  const available_to_agents =
    input.available_to_agents === undefined
      ? current.available_to_agents
      : Number(input.available_to_agents);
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
    notify: (task, current) =>
      task.requested_to === current.requested_to
        ? null
        : { event: 'assigned', recipients: [task.requested_to] },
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
    apply: from(
      ['accepted', 'blocked'],
      'Only an accepted or blocked task can be released.',
      (task) => ({ ...task, ...unowned, requested_to: null, ...unblocked }),
    ),
  },
  block: {
    right: 'progress',
    names: () => 'blocked_on',
    notify: (task) => ({ event: 'blocked', recipients: [task.blocked_on] }),
    apply: from(
      ['accepted', 'blocked'],
      'Accept the task before recording a blocker.',
      (task, input: Body<'block'>) => ({
        ...task,
        status: 'blocked',
        blocked_reason: input.reason.trim(),
        blocked_on: optionalId(input.blocked_on, 'blocked_on'),
      }),
    ),
  },
  unblock: {
    right: 'progress',
    apply: from(['blocked'], 'This task is not blocked.', (task) => ({
      ...task,
      status: 'accepted',
      ...unblocked,
    })),
  },
  complete: {
    right: 'progress',
    notify: (task) => ({ event: 'completed', recipients: [task.requester_id] }),
    apply: from(
      ['open', 'accepted', 'blocked'],
      'This task is already complete.',
      (task, input: Body<'complete'>, { now }) => ({
        ...task,
        result: input.result.trim(),
        status: 'done',
        completed_at: now,
        ...unblocked,
      }),
    ),
  },
  // An unaccepted task never recorded accepted_at, so reopening it as open keeps that null.
  reopen: {
    right: 'progress',
    apply: from(['done'], 'Only a completed task can be reopened.', (task) => ({
      ...task,
      ...(task.accepted_by === null
        ? unowned
        : ({ status: 'accepted', accepted_by: task.accepted_by } as const)),
      result: '',
      completed_at: null,
    })),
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
  const earlier = replay(c, op);
  if (earlier !== null) return receipt(c, compact, earlier);
  // Read the task after the body: nothing else runs between this read and the commit.
  const current = requireTask(env, principal, params.id);
  if (action === 'accept') refuseTaken(current, principal);
  expectRevision(input.expected_revision, current.revision, () =>
    fail(409, 'task_conflict', 'This task changed. Read the latest version before trying again.', {
      kind: 'revision',
      current_revision: current.revision,
    }),
  );
  if (current.archived && action !== 'archive')
    fail(409, 'task_archived', 'Unarchive this task before changing it.');
  if (!permissions(current, principal)[rule.right])
    fail(
      403,
      'task_permission_required',
      'Only the requested person can accept; only the accepted owner or human manager can update progress.',
    );
  const now = new Date().toISOString();
  let task = rule.apply(current, input, { actor: principal, now });
  const changed = taskFields.some((key) => task[key] !== current[key]);
  if (changed)
    task = { ...task, revision: current.revision + 1, updated_at: now, updated_by: principal.id };
  bounded(task);
  const written = { env, principal, task, op },
    named = rule.names?.(input),
    notice = rule.notify?.(task, current);
  tx(env.DB, () => {
    if (named) validateTarget(written, named);
    validateContext(written, action === 'accept' ? 'acceptor' : 'editor');
    recordOperation(written, changed, action);
    if (!changed) return;
    const keys = taskFields.filter((key) => key !== 'id');
    run(
      env.DB,
      `UPDATE workspace_tasks SET ${keys.map((key) => key + '=?').join(',')} WHERE id=?`,
      ...keys.map((key) => task[key]),
      task.id,
    );
    if (isAvailable(task) && !isAvailable(current)) postAvailable(written);
    else if (notice) postEvent(written, notice);
    if (isAvailable(current) && !isAvailable(task)) withdrawOffer(written);
  });
  return receipt(c, compact, { operationId: op.id, task, changed, replayed: false });
}

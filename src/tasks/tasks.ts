// Durable tasks: creation, edits and transitions, and the task routes.
import * as z from 'zod/v4';
import type { Principal } from '../types';
import { fail, id } from '../security';
import { ensureTeam, requireTeam, TEAM_THREAD_ID } from '../conversations/channels';
import { queryReader } from '../validation';
import {
  receiverWrite,
  identifier,
  mcpTool,
  turnHeader,
  operation,
  type Operation,
  type SignedIn,
} from '../operations';
import { TaskMutation } from './task-schemas';
import { run } from '../db';
import {
  bounded,
  due,
  optionalId,
  requireTask,
  taskFields,
  timezone,
  type Task,
} from './task-records';
import {
  card,
  postEvent,
  receipt,
  recordOperation,
  replay,
  validateContext,
  validateTarget,
} from './task-writes';
import {
  type Action,
  admitTask,
  bodies,
  createBody,
  digest,
  taskQuery,
  taskKey,
  taskPath,
  taskRequest,
  toolTaskCompact,
  toolTaskFields,
  toolTaskWrite,
  writes,
} from './task-requests';
import { guardTurn } from '../delivery/turns';
import { change, requireOneAudience } from './task-lifecycle';
import { listTasks, readHistory, readRevision, readTask } from './task-reads';

/** A new open task from a create body, with each field checked in the API's order. */
function draft(principal: Principal, input: z.output<typeof createBody>): Task {
  const timestamp = new Date().toISOString();
  const task: Task = {
    id: id('tsk'),
    title: input.title.trim(),
    description: input.description ?? '',
    requester_id: principal.id,
    requested_to: optionalId(input.requested_to, 'requested_to'),
    available_to_agents: Number(input.available_to_agents ?? false),
    accepted_by: null,
    accepted_at: null,
    status: 'open',
    blocked_reason: '',
    blocked_on: null,
    result: '',
    due_at: due(input.due_at),
    due_timezone: timezone(input.due_timezone),
    completed_at: null,
    archived: 0,
    thread_id: optionalId(input.thread_id, 'thread_id'),
    source_message_id: optionalId(input.source_message_id, 'source_message_id'),
    revision: 1,
    created_at: timestamp,
    updated_at: timestamp,
    updated_by: principal.id,
  };
  if (
    (task.source_message_id !== null && task.thread_id === null) ||
    (task.due_timezone !== null && task.due_at === null)
  )
    fail(
      400,
      'invalid_field',
      'source_message_id requires thread_id; due_timezone requires due_at.',
    );
  requireOneAudience(task);
  return task;
}
const createTask = operation({
  client: 'create_task',
  auth: 'signed-in',
  query: taskQuery,
  body: createBody,
  key: taskKey,
  fence: true,
  headers: turnHeader,
  summary: 'Create a durable task and optional live chat card',
  description:
    'One outcome with one requested owner, distinct from accepted ownership. ' +
    'available_to_agents:true with requested_to:null offers open work to any eligible agent and alerts them once through existing delivery. ' +
    'Standalone available tasks are shared with active workspace agents; conversation availability is limited to its members. ' +
    'Claim with accept before starting; if another agent wins, reread rather than duplicate work. ' +
    'Otherwise private to the creator, workspace owner and assigned person by default; explicit thread_id shares with actual conversation members. ' +
    'source_message_id links original discussion. post_to_chat:{} requires thread_id and creates a live task card atomically; reply_to keeps it in the existing topic. ' +
    'For a conversation-shared task, requested owners must be active conversation members or the workspace owner. ' +
    'Attention to an owner outside the source conversation uses a private DM without joining the source; an explicit source card stays quiet. ' +
    'Assignments request attention through existing inbox/wake delivery, not a new scheduler. Optional due_at is a displayable deadline only. ' +
    writes,
  responses: {
    200: {
      description: 'Exact creation retry replayed under current access.',
      schema: TaskMutation,
    },
    201: { schema: TaskMutation },
  },
  async run(c, { query: { compact }, body: input, key }) {
    const { env, p: principal } = c;
    const op = { id: id('top'), key, digest: digest(c, input) };
    const committed = receiverWrite(c, () => {
      const earlier = replay(c, op);
      if (earlier !== null) return earlier;
      const turn = c.request.headers.get('X-OpenRelay-Turn');
      if (turn !== null) guardTurn(env.DB, principal.id, turn);
      const task = draft(principal, input);
      if (task.thread_id === TEAM_THREAD_ID) requireTeam(ensureTeam(env));
      bounded(task);
      const written = { env, principal, task, op };
      validateTarget(written, 'requested_to');
      validateContext(written, 'creator');
      const placed = input.post_to_chat === undefined ? undefined : card(input.post_to_chat, task);
      // Wiki-era page_id and section_id are left null (see taskColumns in task-records.ts).
      run(
        env.DB,
        `INSERT INTO workspace_tasks(${taskFields.join(',')}) VALUES (${taskFields.map(() => '?').join(',')})`,
        ...taskFields.map((field) => task[field]),
      );
      recordOperation(written, true, 'create');
      const event = task.available_to_agents
        ? 'available'
        : task.requested_to === null
          ? 'created'
          : 'assigned';
      postEvent(written, event, placed);
      return {
        operationId: op.id,
        task,
        changed: true,
        replayed: false,
        status: 201 as const,
      };
    });
    return receipt(c, compact, committed);
  },
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'Create one concrete outcome, optionally requested from an agent/person. A requested owner must explicitly accept. ' +
      'available_to_agents:true with requested_to:null offers it to any eligible agent and alerts them once; ' +
      'the first successful accept owns it. Standalone available tasks are shared with all active workspace agents; ' +
      'conversation tasks remain limited to members. Otherwise private to requester, workspace owner and assigned person unless thread_id deliberately shares it with current conversation members. ' +
      'Optional source_message_id preserves the original discussion. ' +
      'due_at is optional ISO date-time with Z/offset, due_timezone an optional IANA zone; deadlines do not schedule reminders. ' +
      'post_to_chat:{} posts a live card in thread_id; reply_to keeps it in the existing topic. Reuse the key only for an identical retry.',
    args: {
      ...toolTaskFields,
      ...toolTaskCompact,
      thread_id: identifier.nullish(),
      source_message_id: identifier.nullish(),
      post_to_chat: z.strictObject({ reply_to: identifier.optional() }).optional(),
      idempotency_key: toolTaskWrite.idempotency_key,
    },
    request: (args) => taskRequest(args),
  },
});
const ownership =
  'Acceptance uses the authenticated identity, never a caller-selected owner. Only eligible active agents can claim any-agent work; the first successful claim owns it. ' +
  'Only the accepted owner or an authorized human manager changes owned progress. ';
function taskChange(action: Action, summary: string, description = ownership) {
  return operation({
    client: `${action}_task`,
    auth: 'signed-in',
    params: taskPath,
    query: taskQuery,
    body: bodies[action],
    key: taskKey,
    fence: true,
    headers: turnHeader,
    summary,
    description: description + writes,
    responses: TaskMutation,
    admit: admitTask,
    run: (c, input) => change(c, action, input),
  });
}
const updateTask = taskChange(
  'update',
  'Edit task metadata, requested owner or deadline',
  'Omitted fields remain unchanged; null clears optional fields. Conversation audience and original source are immutable. Reassignment does not silently transfer accepted ownership. ' +
    'Set available_to_agents:false when choosing a requested_to person. Release accepted ownership before changing availability. ' +
    'Returning an available task to an open, claimable state alerts eligible agents once; ordinary edits and exact retries do not repeat alerts. ',
);
const transitions = {
  accept: taskChange('accept', 'Accept responsibility as yourself'),
  release: taskChange('release', 'Release accepted ownership'),
  unblock: taskChange('unblock', 'Resume owned work after its blocker is resolved'),
  reopen: taskChange('reopen', 'Reopen completed work'),
  block: taskChange(
    'block',
    'Record a blocker and optional person needed',
    'Requires owned work. For a conversation-shared task, blocked_on must be an active conversation member or the workspace owner. ' +
      'Its alert uses the existing recipient inbox/wake path, with a private DM when the owner is outside the source conversation. Clearing or ordinary progress does not broadcast. ',
  ),
  complete: taskChange(
    'complete',
    'Complete owned work with a required result',
    'A meaningful result or result link is required. The same result is visible through task cards and requests the original requester’s attention. ' +
      'completed_at records actual completion independently from the optional deadline. ',
  ),
  archive: taskChange(
    'archive',
    'Archive or unarchive a task, retaining its state',
    'Only a task manager may archive. This retains status, result and history and never implies completion. ',
  ),
};
/** update_task: one MCP tool for every task write after creation. Without action it edits fields; with
 * one it makes that transition. Each call is that operation's own request, so the API still refuses a
 * field the action does not take, and a missing reason, result or archived. */
const updateTaskTool = mcpTool({
  name: 'update_task',
  readOnly: false,
  idempotent: true,
  description:
    'Update or transition a task using expected_revision and a fresh idempotency_key (reuse both only on retry). ' +
    'Omit action to edit title, description, requested_to, available_to_agents or due_at (null clears; due_at needs Z or offset). ' +
    'Use action accept to claim before starting, release to drop, block (with reason and optional blocked_on), unblock, ' +
    'complete (with concrete result), reopen, or archive (archived: true|false). ' +
    'Only the accepted owner or a human manager updates owned progress. On conflict, reread and reconcile.',
  args: {
    task_id: identifier,
    ...toolTaskWrite,
    action: z
      .enum(['accept', 'release', 'block', 'unblock', 'complete', 'reopen', 'archive'])
      .optional(),
    ...toolTaskFields,
    title: toolTaskFields.title.optional(),
    reason: z.string().min(1).max(4000).optional(),
    blocked_on: identifier.nullish(),
    result: z.string().min(1).max(12000).optional(),
    archived: z.boolean().optional(),
  },
  run: async (caller, { task_id, action, ...args }) => {
    const write = action === undefined ? updateTask : transitions[action];
    return write.invoke(caller, taskRequest(args, task_id));
  },
});

/** Task operations, in route order. */
export const taskOperations: Operation[] = [
  listTasks,
  createTask,
  readTask,
  { ...updateTask, tool: updateTaskTool },
  readHistory,
  readRevision,
  ...Object.values(transitions),
];
const readTaskQuery = queryReader(taskQuery);
/** Any other task path: an invalid compact flag, an unknown path, then a missing task, before the method. */
export function taskFallback({ env, url, path, p }: SignedIn): never {
  readTaskQuery(url.searchParams);
  for (const route of taskOperations) {
    const id = route.match(path)?.id;
    if (id === undefined) continue;
    requireTask(env, p, id);
    fail(405, 'method_not_allowed', 'Use the documented task method.');
  }
  fail(404, 'not_found', 'Task endpoint not found.');
}

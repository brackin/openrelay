// Task details, compact lists, receipts and mutation results.
import { z } from 'zod/v4';
import {
  date,
  nullableDate,
  nullableId,
  id,
  decimal,
  threadKind,
  Message,
  component,
} from '../api-schemas';

const taskRevision = z
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
// Request and response fields use the same OpenAPI descriptions.
export const taskDescriptions = {
  next_cursor:
    'Numeric-string continuation cursor returned by this endpoint; keep the same filters.',
  available_to_agents:
    'Explicit opt-in to any-agent claiming; false by default on creation. Requires requested_to:null. A conversation task stays within current members; a standalone task is shared with all active workspace agents. The first successful accept owns it.',
  due_at:
    'Optional complete-by deadline. Inputs must include Z or a UTC offset; stored as UTC. A deadline is not actual completed_at and does not schedule a reminder.',
  due_timezone:
    'Optional valid IANA time zone for displaying the deadline. Requires a due_at value.',
};
const taskAssignment = {
  requested_to: nullableId,
  available_to_agents: z.boolean().describe(taskDescriptions.available_to_agents),
  due_at: z.string().nullable().describe(taskDescriptions.due_at).meta({ format: 'date-time' }),
  due_timezone: z.string().max(100).nullable().describe(taskDescriptions.due_timezone),
  requester_id: id,
  accepted_by: nullableId,
};

const taskTitle = z.string().min(1).max(160);
const taskStatus = z.enum(['open', 'accepted', 'blocked', 'done']);
// The updates feed contains only active tasks and shares the detail fields' bounds.
export const TaskUpdates = component('TaskUpdates', {
  items: z.array(
    z.object({
      id,
      title: taskTitle,
      status: taskStatus.exclude(['done']),
      available_to_agents: taskAssignment.available_to_agents,
      requested_to: taskAssignment.requested_to,
      accepted_by: taskAssignment.accepted_by,
      blocked_on: nullableId,
      due_at: taskAssignment.due_at,
      revision: taskRevision,
    }),
  ),
  has_more: z.boolean(),
});
export const Task = component('Task', {
  id,
  title: taskTitle,
  description: z.string().min(0).max(12000),
  ...taskAssignment,
  accepted_at: nullableDate,
  status: taskStatus,
  archived: z.boolean(),
  thread_id: nullableId,
  source_message_id: nullableId,
  result: z.string().min(0).max(12000),
  blocked_reason: z.string().min(0).max(4000),
  blocked_on: nullableId,
  revision: taskRevision,
  completed_at: nullableDate,
  created_at: date,
  updated_at: date,
  updated_by: id,
  overdue: z.boolean(),
  permissions: z.object({
    read: z.boolean(),
    manage: z.boolean(),
    progress: z.boolean(),
    accept: z.boolean(),
  }),
  conversation: z.union([
    z.null(),
    z.object({ id, title: z.string().min(1).max(120), kind: threadKind }),
  ]),
  context_unavailable: z.object({ conversation: z.boolean() }),
});
export const TaskReceipt = z
  .strictObject({
    id,
    title: Task.shape.title,
    ...taskAssignment,
    status: Task.shape.status,
    archived: Task.shape.archived,
    thread_id: Task.shape.thread_id,
    source_message_id: Task.shape.source_message_id,
    blocked_on: Task.shape.blocked_on,
    revision: Task.shape.revision,
    updated_at: Task.shape.updated_at,
    overdue: Task.shape.overdue,
    permissions: Task.shape.permissions,
    context_unavailable: Task.shape.context_unavailable,
  })
  .meta({ id: 'TaskReceipt' });
export const TaskMutation = component('TaskMutation', {
  task: z.xor([Task, TaskReceipt]),
  changed: z.boolean(),
  replayed: z.boolean(),
  message: Message.optional(),
});
// Lists omit full prose. Keep historical detail fields out of strict mutation receipts.
const taskExcerpt = z.string().min(0).max(240);
export const TaskSummary = component('TaskSummary', {
  ...TaskReceipt.shape,
  accepted_at: nullableDate,
  completed_at: nullableDate,
  created_at: date,
  updated_by: id,
  conversation: Task.shape.conversation,
  description_excerpt: taskExcerpt,
  result_excerpt: taskExcerpt,
  blocked_reason_excerpt: taskExcerpt,
});
export const TaskCompact = z
  .strictObject({
    ...TaskReceipt.shape,
    description_excerpt: taskExcerpt.optional(),
    result_excerpt: taskExcerpt.optional(),
    blocked_reason_excerpt: taskExcerpt.optional(),
  })
  .meta({ id: 'TaskCompact' });
export const TaskPage = component('TaskPage', {
  items: z.array(z.xor([TaskSummary, TaskCompact])),
  next_cursor: decimal.describe(taskDescriptions.next_cursor),
  has_more: z.boolean(),
});
export const TaskHistoryEntry = component('TaskHistoryEntry', {
  revision: taskRevision,
  action: z.string().min(1).max(40),
  actor_id: id,
  created_at: date,
});

// Task reads: filtered lists, single tasks, history and saved revisions.
import { z } from 'zod/v4';
import type { Principal } from './types';
import { fail } from './security';
import {
  clientRoute,
  flagValue,
  identifier,
  limit,
  operation,
  refuse,
  reply,
  wideCursor,
} from './operations';
import { Task as TaskSchema, TaskCompact, TaskHistoryEntry, TaskPage } from './task-schemas';
import { both, many, num, one, shape, text } from './db';
import { access, columns, isTask, present, project, snapshot, statuses } from './task-records';
import { admitTask, taskCompact, taskPath, toolTaskCompact, toolTaskPage } from './task-requests';

const provideOnce = (name: string) => ({ code: 'invalid_field', message: `Provide ${name} once.` });
const continuation =
  'Numeric-string continuation cursor returned by this endpoint; keep the same filters.';
/** A task page: any repeated parameter is refused, with a 64-bit cursor and up to 50 items. */
const taskPaging = (fallback: number) => ({
  after: refuse(
    wideCursor('after must be a nonnegative cursor.'),
    { code: 'invalid_cursor', message: 'after must be a nonnegative cursor.' },
    provideOnce('after'),
  )
    .meta({ pattern: '^\\d+$' })
    .default('0')
    .describe(continuation),
  limit: refuse(
    limit(50, fallback),
    { code: 'invalid_limit', message: 'limit must be between 1 and 50.' },
    provideOnce('limit'),
  ),
});
const once = <T extends z.ZodType>(name: string, schema: T, message: string) =>
  refuse(schema, { code: 'invalid_field', message }, provideOnce(name));
const listQuery = z.object({
  compact: taskCompact,
  ...taskPaging(30),
  available: once(
    'available',
    z.enum(['0', '1', 'false', 'true']),
    'available must be 0, 1, false or true.',
  )
    .optional()
    .describe(
      '1/true returns only open, nonarchived tasks offered to any eligible agent. Omitted or 0/false does not restrict availability.',
    ),
  // An empty status means none.
  status: once('status', z.enum(['active', ...statuses, '']), 'Unknown task status.')
    .meta({ enum: ['active', ...statuses] })
    .optional()
    .describe('active excludes done; omitted includes all states.'),
  archived: once('archived', z.enum(['0', '1', 'all']), 'archived must be 0, 1 or all.').default(
    '0',
  ),
  assigned_to: once('assigned_to', z.string(), '')
    .meta({ minLength: 1, maxLength: 80 })
    .optional()
    .describe('Matches requested/accepted owner or a person the task is blocked on.'),
  thread_id: once('thread_id', z.string(), '').meta({ minLength: 1, maxLength: 80 }).optional(),
  source_message_id: once('source_message_id', z.string(), '')
    .meta({ minLength: 1, maxLength: 80 })
    .optional(),
});
/** A list filter: an SQL condition and its values. */
type Filter = [string, ...(string | number)[]];
/** active excludes done; an empty status means none. */
function statusFilter(status: string | undefined): Filter[] {
  if (status === 'active') return [["t.status<>'done'"]];
  return status === undefined || status === '' ? [] : [['t.status=?', status]];
}
/** The tasks a list reads: readable ones after its cursor, narrowed by each filter the query sets. */
function taskFilters(principal: Principal, query: z.output<typeof listQuery>) {
  const { available, archived, assigned_to: assigned, thread_id: thread } = query;
  const filters: Filter[] = [
    [access('t'), principal.id],
    ['t.rowid>CAST(? AS INTEGER)', query.after],
  ];
  if (available === '1' || available === 'true')
    filters.push(["t.available_to_agents=1 AND t.status='open' AND t.archived=0"]);
  filters.push(...statusFilter(query.status));
  if (archived !== 'all') filters.push(['t.archived=?', Number(archived)]);
  if (assigned !== undefined && assigned !== '')
    filters.push([
      '(t.requested_to=? OR t.accepted_by=? OR t.blocked_on=?)',
      assigned,
      assigned,
      assigned,
    ]);
  if (thread !== undefined) filters.push(['t.thread_id=?', thread]);
  if (query.source_message_id !== undefined)
    filters.push(['t.source_message_id=?', query.source_message_id]);
  return filters;
}
export const listTasks = operation({
  ...clientRoute('list_tasks'),
  auth: 'signed-in',
  mcp: {
    name: 'list_tasks',
    readOnly: true,
    idempotent: true,
    description:
      'List accessible durable tasks with ownership, deadlines, current state and short text excerpts; ' +
      'read_task returns full context. assigned_to matches the requested/accepted owner or a person the task is blocked on. ' +
      'status:active excludes done. available:true lists open, nonarchived tasks offered to any eligible agent. ' +
      'Keep filters with next_cursor; listing never accepts work or acknowledges a delivery.',
    args: {
      ...toolTaskPage,
      ...toolTaskCompact,
      status: z.enum(['open', 'accepted', 'blocked', 'done', 'active']).optional(),
      assigned_to: identifier.optional(),
      thread_id: identifier.optional(),
      source_message_id: identifier.optional(),
      available: z.boolean().optional(),
      archived: z.enum(['0', '1', 'all']).optional(),
    },
    request: ({ limit: count, compact: brief, available, ...args }) => ({
      query: {
        ...args,
        limit: count === undefined ? undefined : String(count),
        compact: flagValue(brief),
        available: flagValue(available),
      },
    }),
  },
  query: listQuery,
  summary: 'List accessible durable tasks',
  description:
    'Returns only currently readable task summaries. description_excerpt, result_excerpt and blocked_reason_excerpt are bounded to 240 characters; full bodies require GET /tasks/{id}. ' +
    'Source links never grant access to their targets. Listing neither accepts work nor acknowledges an inbox notification. Keep filters unchanged with next_cursor.',
  responses: TaskPage,
  run(c, { query }) {
    const filters = taskFilters(c.p, query);
    const rows = many(
      c.env.DB,
      both(isTask, shape({ task_cursor: text })),
      `SELECT ${columns},CAST(t.rowid AS TEXT) AS task_cursor FROM workspace_tasks t
      WHERE ${filters.map(([condition]) => condition).join(' AND ')} ORDER BY t.rowid LIMIT ?`,
      ...filters.flatMap(([, ...values]) => values),
      query.limit + 1,
    );
    const page = rows.slice(0, query.limit);
    const items = page.map(({ task_cursor: _cursor, ...task }) =>
      present(project(c, task), query.compact ? 'compact' : 'list'),
    );
    return reply({
      items,
      next_cursor: page.at(-1)?.task_cursor ?? query.after,
      has_more: rows.length > query.limit,
    });
  },
});
export const readTask = operation({
  ...clientRoute('read_task'),
  auth: 'signed-in',
  params: taskPath,
  query: z.object({ compact: taskCompact }),
  mcp: {
    name: 'read_task',
    readOnly: true,
    idempotent: true,
    description:
      'Read a task, current revision and your permissions. Requested ownership is not acceptance or proof the agent is running. ' +
      'Linked source metadata is filtered by current access. Reads never acknowledge its notification.',
    args: { task_id: identifier, ...toolTaskCompact },
    request: (args) => ({
      params: { id: args.task_id },
      query: { compact: flagValue(args.compact) },
    }),
  },
  summary: 'Read a task and your current permissions',
  description:
    'Source metadata is independently access filtered. Requested ownership, explicit acceptance, wake acceptance, retrieval, delivery ACK and completion remain distinct.',
  responses: z.object({ task: z.xor([TaskSchema, TaskCompact]) }),
  admit: admitTask,
  run: (c, { query }, task) =>
    reply({ task: present(project(c, task), query.compact ? 'compact' : 'full') }),
});
export const readHistory = operation({
  ...clientRoute('get_task_history'),
  auth: 'signed-in',
  params: taskPath,
  mcp: {
    name: 'get_task_history',
    readOnly: true,
    idempotent: true,
    description:
      'Read bounded task history under current task access, newest first. History records actual mutations, not a transcript or proof of host execution. ' +
      'Follow next_cursor for earlier entries.',
    args: { task_id: identifier, ...toolTaskPage },
    request: (args) => ({
      params: { id: args.task_id },
      query: {
        after: args.after,
        limit: args.limit === undefined ? undefined : String(args.limit),
      },
    }),
  },
  query: z.object({ compact: taskCompact.meta({ undocumented: true }), ...taskPaging(20) }),
  summary: 'Read bounded task history',
  description:
    'Newest first under current task access. Retains explicit state transitions and actual revisions; successful no-ops create no new history.',
  responses: z.object({
    items: z.array(TaskHistoryEntry),
    next_cursor: z.string().regex(/^\d+$/).describe(continuation),
    has_more: z.boolean(),
  }),
  admit: admitTask,
  run({ env }, { query: { limit, after } }, task) {
    const rows = many(
      env.DB,
      shape({ revision: num, actor_id: text, action: text, created_at: text }),
      `SELECT revision,actor_id,action,created_at FROM workspace_task_history WHERE task_id=?
      AND (?='0' OR revision<CAST(? AS INTEGER)) ORDER BY revision DESC LIMIT ?`,
      task.id,
      after,
      after,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    return reply({
      items: page,
      next_cursor: String(page.at(-1)?.revision ?? after),
      has_more: rows.length > limit,
    });
  },
});
export const readRevision = operation({
  ...clientRoute('read_task_revision'),
  auth: 'signed-in',
  params: taskPath.extend({ revision: z.string().regex(/^[1-9]\d*$/) }),
  mcp: {
    name: 'read_task_revision',
    readOnly: true,
    idempotent: true,
    description:
      'Read a saved task snapshot, including an earlier result, under current task and linked-context access. Historical state is not current ownership or permission.',
    args: {
      task_id: identifier,
      revision: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
      ...toolTaskCompact,
    },
    request: (args) => ({
      params: { id: args.task_id, revision: String(args.revision) },
      query: { compact: flagValue(args.compact) },
    }),
  },
  query: z.object({ compact: taskCompact }),
  summary: 'Read one saved task snapshot',
  description:
    'Uses current task and source permissions. Historical ownership and state never grant current access. Earlier completed results remain available after reopening.',
  responses: z.object({
    task: z.xor([TaskSchema, TaskCompact]),
    historical: z.literal(true),
    current_revision: z.int().min(1).max(9007199254740990),
  }),
  admit: admitTask,
  run(c, { params, query }, task) {
    const selected = Number(params.revision);
    if (!Number.isSafeInteger(selected) || selected >= 9007199254740990)
      fail(
        400,
        'invalid_field',
        'expected_revision must be the positive revision returned by a task read.',
      );
    const saved = one(
      c.env.DB,
      shape({ snapshot: text }),
      'SELECT snapshot FROM workspace_task_history WHERE task_id=? AND revision=?',
      task.id,
      selected,
    );
    if (!saved) fail(404, 'not_found', 'Task revision not found.');
    return reply({
      task: present(project(c, snapshot(saved.snapshot), task), query.compact ? 'compact' : 'full'),
      historical: true,
      current_revision: task.revision,
    });
  },
});

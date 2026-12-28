// Task reads: filtered lists, single tasks, history and saved revisions.
import * as z from 'zod/v4';
import type { Principal } from '../types';
import { fail } from '../security';
import {
  flagValue,
  identifier,
  limit,
  operation,
  provideOnce,
  refuse,
  reply,
  wideCursor,
} from '../operations';
import {
  statuses,
  Task as TaskSchema,
  TaskCompact,
  TaskHistoryEntry,
  TaskPage,
  taskDescriptions,
  maxTaskRevision,
  taskRevision,
} from './task-schemas';
import { both, type Db, many, maybe, num, one, shape, text } from '../db';
import {
  access,
  activeAssignments,
  columns,
  isTask,
  listViewer,
  present,
  snapshot,
} from './task-records';
import {
  admitTask,
  taskCompact,
  taskQuery,
  taskPath,
  toolTaskCompact,
  toolTaskPage,
} from './task-requests';

/** A task page: any repeated parameter is refused, with a 64-bit cursor and up to 50 items. */
const taskPaging = (fallback: number) => ({
  after: wideCursor('after must be a nonnegative cursor.', provideOnce('after'))
    .meta({ pattern: '^\\d+$' })
    .default('0')
    .describe(taskDescriptions.next_cursor),
  limit: limit(50, fallback, { once: provideOnce('limit') }),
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
// Legacy callers can send an empty status or assignee to omit that filter.
const hasValue = (value: string | undefined): value is string =>
  value !== undefined && value !== '';
function indexedAssignments({ status, archived, assigned_to, after }: z.output<typeof listQuery>) {
  if (status !== 'active' || archived !== '0' || !hasValue(assigned_to)) return;
  return activeAssignments(assigned_to, after);
}

const availableOnly = (value: string | undefined) => value === '1' || value === 'true';

// A new agent may see just a few tasks in a large workspace. Probe every route
// to access() through its index, stopping early for viewers with broad access.
// These IDs only narrow the search. The full authorization predicate still runs.
function sparseTasks(db: Db, viewer: Principal, query: z.output<typeof listQuery>) {
  if (
    viewer.kind === 'owner' ||
    query.thread_id !== undefined ||
    query.source_message_id !== undefined ||
    availableOnly(query.available)
  )
    return;
  return one(
    db,
    shape({ ids: maybe(text) }),
    `SELECT CASE WHEN COUNT(*)<=128 THEN json_group_array(id) END AS ids FROM (
    SELECT task_id AS id FROM workspace_task_access WHERE principal_id=?
    UNION ALL SELECT id FROM workspace_tasks WHERE requester_id=?
    UNION ALL SELECT t.id FROM thread_members tm CROSS JOIN workspace_tasks t ON t.thread_id=tm.thread_id
      WHERE tm.principal_id=?
    UNION ALL SELECT id FROM workspace_tasks WHERE available_to_agents=1 AND ?='agent'
    LIMIT 129)`,
    viewer.id,
    viewer.id,
    viewer.id,
    viewer.kind,
  )?.ids;
}

/** The tasks a list reads: readable ones after its cursor, narrowed by each filter the query sets. */
function taskFilters(
  principal: Principal,
  query: z.output<typeof listQuery>,
  indexedAssignment: boolean,
) {
  const { available, archived, assigned_to: assigned, status, thread_id: thread } = query;
  const filters: Filter[] = [
    [access('t'), principal.id],
    ['t.rowid>CAST(? AS INTEGER)', query.after],
  ];
  if (availableOnly(available))
    filters.push(["t.available_to_agents=1 AND t.status='open' AND t.archived=0"]);
  if (status === 'active') filters.push(["t.status<>'done'"]);
  else if (hasValue(status)) filters.push(['t.status=?', status]);
  if (archived !== 'all') filters.push(['t.archived=?', Number(archived)]);
  if (!indexedAssignment && hasValue(assigned))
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
  client: 'list_tasks',
  auth: 'signed-in',
  mcp: {
    readOnly: true,
    description:
      'List accessible durable tasks with ownership, deadlines, current state and short text excerpts; ' +
      'read_task returns full context. assigned_to matches the requested/accepted owner or a person the task is blocked on. ' +
      'status:active excludes done. available:true lists open, nonarchived tasks offered to any eligible agent. ' +
      'Keep filters with next_cursor; listing never accepts work or acknowledges a delivery.',
    args: {
      ...toolTaskPage,
      ...toolTaskCompact,
      status: z.enum([...statuses, 'active']).optional(),
      assigned_to: identifier.optional(),
      thread_id: identifier.optional(),
      source_message_id: identifier.optional(),
      available: z.boolean().optional(),
      archived: z.enum(['0', '1', 'all']).optional(),
    },
    request: ({ limit: count, compact: brief, available, ...args }) => ({
      query: {
        ...args,
        limit: count?.toString(),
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
    const assigned = indexedAssignments(query);
    const filters = taskFilters(c.p, query, !!assigned);
    const ids = assigned ? undefined : sparseTasks(c.env.DB, c.p, query);
    if (ids != null) filters.push(['t.id IN (SELECT value FROM json_each(?))', ids]);
    const source = assigned
      ? `(${assigned.sql} ORDER BY position) candidates CROSS JOIN workspace_tasks t ON t.rowid=candidates.position`
      : 'workspace_tasks t';
    const rows = many(
      c.env.DB,
      both(isTask, shape({ task_cursor: text })),
      `SELECT ${columns},CAST(t.rowid AS TEXT) AS task_cursor FROM ${source}
      WHERE ${filters.map(([condition]) => condition).join(' AND ')} ORDER BY ${assigned ? 'candidates.position' : 't.rowid'} LIMIT ?`,
      ...(assigned?.values ?? []),
      ...filters.flatMap(([, ...values]) => values),
      query.limit + 1,
    );
    const page = rows.slice(0, query.limit);
    const viewer = listViewer(c);
    const items = page.map(({ task_cursor: _cursor, ...task }) =>
      present(viewer, { task }, query.compact ? 'compact' : 'list'),
    );
    return reply({
      items,
      next_cursor: page.at(-1)?.task_cursor ?? query.after,
      has_more: rows.length > query.limit,
    });
  },
});
export const readTask = operation({
  client: 'read_task',
  auth: 'signed-in',
  params: taskPath,
  query: taskQuery,
  mcp: {
    readOnly: true,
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
    reply({ task: present(c, { task }, query.compact ? 'compact' : 'full') }),
});
export const readHistory = operation({
  client: 'get_task_history',
  auth: 'signed-in',
  params: taskPath,
  mcp: {
    readOnly: true,
    description:
      'Read bounded task history under current task access, newest first. History records actual mutations, not a transcript or proof of host execution. ' +
      'Follow next_cursor for earlier entries.',
    args: { task_id: identifier, ...toolTaskPage },
    request: (args) => ({
      params: { id: args.task_id },
      query: {
        after: args.after,
        limit: args.limit?.toString(),
      },
    }),
  },
  query: z.object({ compact: taskCompact.meta({ undocumented: true }), ...taskPaging(20) }),
  summary: 'Read bounded task history',
  description:
    'Newest first under current task access. Retains explicit state transitions and actual revisions; successful no-ops create no new history.',
  responses: z.object({
    items: z.array(TaskHistoryEntry),
    next_cursor: TaskPage.shape.next_cursor,
    has_more: z.boolean(),
  }),
  admit: admitTask,
  run({ env }, { query: { limit, after } }, task) {
    // Keep an exclusive bound even on the first page so SQLite can seek by
    // (task_id, revision) instead of walking past every newer snapshot.
    const rows = many(
      env.DB,
      shape({ revision: num, actor_id: text, action: text, created_at: text }),
      `SELECT revision,actor_id,action,created_at FROM workspace_task_history WHERE task_id=?
      AND revision<CAST(? AS INTEGER) ORDER BY revision DESC LIMIT ?`,
      task.id,
      after === '0' ? maxTaskRevision + 1 : after,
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
  client: 'read_task_revision',
  auth: 'signed-in',
  params: taskPath.extend({ revision: z.string().regex(/^[1-9]\d*$/) }),
  mcp: {
    readOnly: true,
    description:
      'Read a saved task snapshot, including an earlier result, under current task and linked-context access. Historical state is not current ownership or permission.',
    args: {
      task_id: identifier,
      revision: taskRevision,
      ...toolTaskCompact,
    },
    request: (args) => ({
      params: { id: args.task_id, revision: String(args.revision) },
      query: { compact: flagValue(args.compact) },
    }),
  },
  query: taskQuery,
  summary: 'Read one saved task snapshot',
  description:
    'Uses current task and source permissions. Historical ownership and state never grant current access. Earlier completed results remain available after reopening.',
  responses: z.object({
    task: z.xor([TaskSchema, TaskCompact]),
    historical: z.literal(true),
    current_revision: taskRevision,
  }),
  admit: admitTask,
  run(c, { params, query }, task) {
    const selected = Number(params.revision);
    if (!Number.isSafeInteger(selected) || selected > maxTaskRevision)
      fail(400, 'invalid_field', 'Use a positive revision returned by a task read.');
    const saved = one(
      c.env.DB,
      shape({ snapshot: text }),
      'SELECT snapshot FROM workspace_task_history WHERE task_id=? AND revision=?',
      task.id,
      selected,
    );
    if (!saved) fail(404, 'not_found', 'Task revision not found.');
    return reply({
      task: present(
        c,
        { task: snapshot(saved.snapshot), current: task },
        query.compact ? 'compact' : 'full',
      ),
      historical: true,
      current_revision: task.revision,
    });
  },
});

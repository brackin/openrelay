// Durable task records: rows and snapshots, field values, access, permissions and how a task is shown.
import { statuses } from './task-schemas';
import type { Env, Principal } from '../types';
import { fail, hash } from '../security';
import { findThread, memberOf, isMember } from '../conversations/conversation-access';
import type { SignedIn } from '../operations';
import {
  decode,
  type Db,
  literal,
  many,
  maybe,
  nil,
  num,
  one,
  parseJsonColumn,
  record,
  shape,
  text,
  type Decoded,
  type Row,
} from '../db';

// Rows and older snapshots can hold retired columns. Reads select only these fields, in this
// order (the order of every task response), and saved snapshots are narrowed to them.
// workspace_tasks.page_id and section_id are such columns, kept from the removed Wiki (0036): they
// are always null, so never read or write them.
const taskColumns = {
  id: text,
  title: text,
  description: text,
  requester_id: text,
  requested_to: maybe(text),
  available_to_agents: num,
  accepted_by: maybe(text),
  accepted_at: maybe(text),
  status: literal(...statuses),
  blocked_reason: text,
  blocked_on: maybe(text),
  result: text,
  due_at: maybe(text),
  due_timezone: maybe(text),
  completed_at: maybe(text),
  archived: num,
  thread_id: maybe(text),
  source_message_id: maybe(text),
  revision: num,
  created_at: text,
  updated_at: text,
  updated_by: text,
};
const isTaskField = (key: string): key is keyof typeof taskColumns => key in taskColumns;
export const taskFields = Object.keys(taskColumns).filter(isTaskField);
const isTaskBase = shape(taskColumns);
// The 0034 CHECKs: whether someone has accepted the task, and when it was completed, depend on its status.
const isOpen = shape({ status: literal('open'), accepted_by: nil, accepted_at: nil });
const isAccepted = shape({ status: literal('accepted', 'blocked'), accepted_by: text });
const isDone = shape({ status: literal('done'), completed_at: text });
export type Task = Decoded<typeof isTaskBase> &
  (Decoded<typeof isOpen> | Decoded<typeof isAccepted> | Decoded<typeof isDone>);
export const isTask = (row: Row): row is Row & Task =>
  isTaskBase(row) && (isOpen(row) || isAccepted(row) || isDone(row));
export const isReceipt = shape({
  id: text,
  task_id: text,
  request_hash: text,
  snapshot: text,
  changed: num,
});
export const columns = taskFields.map((field) => 't.' + field).join(',');
export function snapshot(saved: string): Task {
  const value = parseJsonColumn(saved);
  const fields: Row = {};
  if (record(value)) for (const field of taskFields) fields[field] = value[field];
  // Snapshots saved before 0035 have no availability; it projects as false.
  fields.available_to_agents ??= 0;
  return decode(isTask, fields);
}
/** JSON with sorted object keys, so equal values have one text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!record(value)) return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return (
    '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}'
  );
}
export function bounded(task: Task) {
  if (Buffer.byteLength(JSON.stringify(task)) > 60000)
    fail(400, 'task_too_large', 'The saved task must fit within 60,000 UTF-8 bytes.');
}
export function optionalId(value: unknown, field: string): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 80)
    fail(400, 'invalid_field', `${field} must be a nonempty string of at most 80 characters.`);
  const result = value.trim();
  if (field === 'requested_to' && result.toLowerCase() === 'any')
    fail(
      400,
      'invalid_field',
      'requested_to needs a person ID. To offer work to any agent, use available_to_agents:true with requested_to:null (CLI: --any-agent).',
    );
  if (
    (field === 'source_message_id' || field === 'reply_to') &&
    !/^msg_[A-Za-z0-9_-]{1,76}$/.test(result)
  )
    fail(400, 'invalid_field', field + ' must be a msg_ ID.');
  return result;
}
export const isAvailable = (task: Task) =>
  !!task.available_to_agents && !task.archived && task.status === 'open';
export const invalidDue = 'due_at requires an ISO date and time with Z or an explicit offset.';
export const invalidTimezone = 'due_timezone must be an IANA timezone such as America/Los_Angeles.';
const dueFormat =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** A real calendar time survives a round trip through Date.UTC, from year 1000. */
function isCalendarTime(match: RegExpExecArray) {
  const [text, year = '', month = '', day = '', hour = '', minute = '', second = '00'] = match;
  const time = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  return (
    +year >= 1000 &&
    time.toISOString().slice(0, 19) === `${year}-${month}-${day}T${hour}:${minute}:${second}` &&
    Number.isFinite(Date.parse(text))
  );
}
/** Offsets reach ±14:00. */
const realOffset = /^(Z|[+-](0\d|1[0-3]):[0-5]\d|[+-]14:00)$/;
export function due(value: unknown): string | null {
  if (value == null) return null;
  const match = typeof value === 'string' ? dueFormat.exec(value) : null;
  if (match === null) fail(400, 'invalid_field', invalidDue);
  if (!isCalendarTime(match) || !realOffset.test(match[7] ?? ''))
    fail(400, 'invalid_field', 'due_at must be a valid calendar date and time.');
  const utc = new Date(match[0]).toISOString();
  // The stored timestamp must round-trip through the same year bounds on edits.
  if (utc.startsWith('+') || utc.startsWith('0')) fail(400, 'invalid_field', invalidDue);
  return utc;
}
export function timezone(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string' && value.length <= 100 && !/^[+-]/.test(value)) {
    try {
      return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      // Unrecognized names use the same field error as malformed input.
    }
  }
  fail(400, 'invalid_field', invalidTimezone);
}

// Access. Who may read a task is one SQL condition; what they may do with it follows from the task.
export function access(alias: string) {
  return `EXISTS(SELECT 1 FROM principals actor WHERE actor.id=? AND actor.active=1 AND
    (actor.kind='owner' OR ${alias}.requester_id=actor.id
      OR (${alias}.thread_id IS NOT NULL AND ${memberOf(`${alias}.thread_id`, 'actor.id')})
      OR (${alias}.thread_id IS NULL AND ((${alias}.available_to_agents=1 AND actor.kind='agent')
        OR EXISTS(SELECT 1 FROM workspace_task_access grant_row WHERE grant_row.task_id=${alias}.id AND grant_row.principal_id=actor.id)))))`;
}
export function permissions(task: Task, principal: Principal) {
  const manage = principal.kind === 'owner' || task.requester_id === principal.id;
  return {
    read: true,
    manage,
    progress: task.accepted_by === principal.id || (principal.kind !== 'agent' && manage),
    accept:
      !task.archived &&
      task.status === 'open' &&
      (task.requested_to === null || task.requested_to === principal.id) &&
      (!task.available_to_agents || principal.kind === 'agent'),
  };
}
export type Right = Exclude<keyof ReturnType<typeof permissions>, 'read'>;
export function requireTask(env: Env, principal: Principal, task: string) {
  const value = one(
    env.DB,
    isTask,
    `SELECT ${columns} FROM workspace_tasks t WHERE t.id=? AND ${access('t')}`,
    task,
    principal.id,
  );
  if (!value) fail(404, 'not_found', 'Task not found.');
  return value;
}
type Viewer = Pick<SignedIn, 'env' | 'p'> & {
  threads?: Map<string, ReturnType<typeof findThread>>;
  memberships?: Map<string, boolean>;
};
// Reuse source checks only while projecting one synchronous page for one viewer.
export function listViewer({ env, p }: Viewer): Viewer {
  return { env, p, threads: new Map(), memberships: new Map() };
}
/** Accepting a conversation task requires current membership, unless the caller is the owner. */
function rights({ env, p, memberships }: Viewer, task: Task) {
  const granted = permissions(task, p);
  if (!granted.accept || p.kind === 'owner' || task.thread_id === null) return granted;
  const accept = memberships?.get(task.thread_id) ?? isMember(env, task.thread_id, p.id);
  memberships?.set(task.thread_id, accept);
  return { ...granted, accept };
}
const overdue = (task: Task) =>
  !task.archived &&
  task.status !== 'done' &&
  task.due_at !== null &&
  task.due_at < new Date().toISOString();
function taskSource({ env, p, threads }: Viewer, id: string | null) {
  if (id === null) return null;
  const saved = threads?.get(id);
  if (saved !== undefined) return saved;
  const source = findThread(env, id, p);
  threads?.set(id, source);
  return source;
}
// Link metadata follows the referenced object's permission boundary, never the
// task's audience. Cards carry IDs only and always resolve through this projection.
function project(viewer: Viewer, task: Task, current: Task) {
  const source = taskSource(viewer, task.thread_id);
  const conversation = source && { id: source.id, title: source.title, kind: source.kind };
  return {
    ...task,
    available_to_agents: !!task.available_to_agents,
    archived: !!task.archived,
    thread_id: conversation?.id ?? null,
    source_message_id: conversation ? task.source_message_id : null,
    conversation,
    context_unavailable: { conversation: task.thread_id !== null && conversation === null },
    permissions: rights(viewer, current),
    overdue: overdue(task),
  };
}
// Match only the first 240 Unicode code points, including line breaks.
const excerpt = (value: string) =>
  value.length <= 240 ? value : (/^.{0,240}/su.exec(value)?.[0] ?? '');
/** Presentation follows access filtering. A list item swaps text for excerpts; compact reads keep only nonempty
 * excerpts and drop repeated metadata, with a full read for execution; a compact receipt omits already-known text. */
export function present(
  viewer: Viewer,
  { task, current = task }: { task: Task; current?: Task },
  view: 'full' | 'list' | 'compact' | 'receipt',
) {
  const visible = project(viewer, task, current);
  if (view === 'full') return visible;
  const { description, result, blocked_reason, ...rest } = visible;
  const excerpts =
    view === 'receipt'
      ? {}
      : Object.fromEntries(
          Object.entries({ description, result, blocked_reason })
            .filter(([, value]) => view === 'list' || value.length > 0)
            .map(([key, value]) => [key + '_excerpt', excerpt(value)]),
        );
  if (view === 'list') return { ...rest, ...excerpts };
  const {
    created_at: _created,
    accepted_at: _accepted,
    completed_at: _completed,
    updated_by: _author,
    conversation: _conversation,
    ...state
  } = rest;
  return { ...state, ...excerpts };
}
function readTaskToken(db: Db, principal: string) {
  const row = one(
    db,
    shape({ state: text }),
    `SELECT json_group_array(json_array(id,revision)) AS state FROM
    (SELECT t.id,t.revision FROM workspace_tasks t WHERE ${access('t')} ORDER BY t.id)`,
    principal,
  );
  return hash(row?.state ?? '[]');
}

// Migration 0067 tracks writes to the three tables used alongside principals
// in access(). Keep this dependency list in sync with that predicate. The
// counter stays internal: changes invisible to this viewer must hash identically.
function taskTokenVersion(db: Db, principal: string) {
  try {
    return one(
      db,
      shape({ version: text }),
      `SELECT r.revision || '/' || data_version || '/' || p.kind AS version
       FROM task_token_revision r, pragma_data_version, principals p
       WHERE p.id=? AND p.active=1 AND typeof(r.revision)='integer'`,
      principal,
    )?.version;
  } catch {
    // Older schemas lack the counter. The full authorized read can still run.
    return undefined;
  }
}
// The browser digest and agent wake hints depend on the same access and
// task revisions. Keep their projections separate, bounded and per viewer.
// Never cache uncommitted results, including versions later rolled back.
function taskSummary<A extends string | Principal, T>(read: (db: Db, viewer: A) => T) {
  const summaries = new WeakMap<Db, Map<string, { version: string; value: T }>>();
  return (db: Db, viewer: A) => {
    if (db.isTransaction) return read(db, viewer);
    const id = typeof viewer === 'string' ? viewer : viewer.id;
    const version = taskTokenVersion(db, id);
    if (version === undefined) {
      summaries.delete(db);
      return read(db, viewer);
    }
    let cache = summaries.get(db);
    const cached = cache?.get(id);
    if (cached?.version === version) return cached.value;
    const value = read(db, viewer);
    if (!cache) {
      cache = new Map();
      summaries.set(db, cache);
    }
    cache.set(id, { version, value });
    if (cache.size > 128) {
      const oldest = cache.keys().next();
      if (oldest.value !== undefined) cache.delete(oldest.value);
    }
    return value;
  };
}

export const taskChangeToken = taskSummary(readTaskToken);

// Each role is already ordered by rowid in its active index. UNION merges
// overlapping roles without losing task order. Apply access before LIMIT.
const assignmentRoles = ['requested_to', 'accepted_by', 'blocked_on'];
const assignmentRows = assignmentRoles
  .map(
    (role) => `SELECT rowid AS position FROM workspace_tasks
    WHERE archived=0 AND status<>'done' AND ${role}=? AND rowid>CAST(? AS INTEGER)`,
  )
  .join(' UNION ');

export function activeAssignments(principal: string, after = '0') {
  return { sql: assignmentRows, values: assignmentRoles.flatMap(() => [principal, after]) };
}

function readTaskUpdates(db: Db, principal: Principal) {
  const assignments = activeAssignments(principal.id);
  const rows = many(
    db,
    shape({
      id: text,
      title: text,
      status: literal('open', 'accepted', 'blocked'),
      requested_to: maybe(text),
      available_to_agents: num,
      accepted_by: maybe(text),
      blocked_on: maybe(text),
      due_at: maybe(text),
      revision: num,
    }),
    `SELECT t.id,t.title,t.status,t.requested_to,t.available_to_agents,t.accepted_by,t.blocked_on,t.due_at,t.revision
    FROM (${assignments.sql}
      UNION SELECT rowid FROM workspace_tasks WHERE available_to_agents=1 AND status='open' AND archived=0
        AND ?='agent' AND (thread_id IS NULL OR ${memberOf('workspace_tasks.thread_id')})
      ORDER BY position) candidates
    CROSS JOIN workspace_tasks t ON t.rowid=candidates.position
    WHERE ${access('t')} ORDER BY candidates.position LIMIT 6`,
    ...assignments.values,
    principal.kind,
    principal.id,
    principal.id,
  );
  return {
    items: rows
      .slice(0, 5)
      .map((task) => ({ ...task, available_to_agents: !!task.available_to_agents })),
    has_more: rows.length > 5,
  };
}

const taskHints = taskSummary(readTaskUpdates);
export function taskUpdates(env: Env, principal: Principal) {
  return taskHints(env.DB, principal);
}

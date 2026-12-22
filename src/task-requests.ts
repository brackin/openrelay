// Task requests: write bodies, shared query and path parameters, MCP arguments and request digests.
import { z } from 'zod/v4';
import { hash } from './security';
import { compact, flagValue, identifier, refuse, strict, units, type SignedIn } from './operations';
import { canonical, requireTask } from './task-records';

// Write bodies: each field is checked in the order the API always has, and unknown fields first.
const unknownField = (fields: z.ZodRawShape) => (key: string) => ({
  code: 'invalid_field',
  message:
    key === 'revision' && 'expected_revision' in fields
      ? 'Unknown task field "revision". Use expected_revision with the revision returned by a task read.'
      : `Unknown task field ${JSON.stringify(key)}.`,
});
const writeBody = <S extends z.ZodRawShape>(fields: S) => strict(fields, unknownField(fields));
/** Required text, trimmed by run(); the hash covers the text as sent. */
const words = (field: string, max: number) =>
  refuse(
    units(1, max).refine((value) => !!value.trim()),
    {
      code: 'invalid_field',
      message: `${field} must be a nonempty string of at most ${max} characters.`,
    },
  );
const prose = (field: string, max: number) =>
  refuse(units(0, max), {
    code: 'invalid_field',
    message: `${field} must be text of at most ${max} characters.`,
  });
const choice = (field: string) =>
  refuse(z.boolean(), { code: 'invalid_field', message: `${field} must be true or false.` });
const reference = (field: string) => words(field, 80).nullable().optional();
const editable = {
  title: words('title', 160),
  description: prose('description', 12000).optional(),
  requested_to: reference('requested_to'),
  available_to_agents: choice('available_to_agents')
    .optional()
    .describe(
      'Explicit opt-in to any-agent claiming; false by default on creation. Requires requested_to:null. ' +
        'A conversation task stays within current members; a standalone task is shared with all active workspace agents. The first successful accept owns it.',
    ),
  due_at: refuse(z.string(), {
    code: 'invalid_field',
    message: 'due_at requires an ISO date and time with Z or an explicit offset.',
  })
    .meta({ format: 'date-time' })
    .nullable()
    .optional()
    .describe(
      'Optional complete-by deadline. Inputs must include Z or a UTC offset; stored as UTC. A deadline is not actual completed_at and does not schedule a reminder.',
    ),
  due_timezone: refuse(units(0, 100), {
    code: 'invalid_field',
    message: 'due_timezone must be an IANA timezone such as America/Los_Angeles.',
  })
    .nullable()
    .optional()
    .describe(
      'Optional valid IANA time zone for displaying the deadline. Requires a due_at value.',
    ),
};
const bodyKey = refuse(units(1, 160), {
  code: 'invalid_field',
  message: 'idempotency_key must be a nonempty string of at most 160 characters.',
}).optional();
const expectedRevision = refuse(z.int().min(1).max(9007199254740989), {
  code: 'invalid_field',
  message: 'expected_revision must be the positive revision returned by a task read.',
});
const revisionBody = { expected_revision: expectedRevision, idempotency_key: bodyKey };
export const createBody = writeBody({
  ...editable,
  thread_id: reference('thread_id'),
  source_message_id: reference('source_message_id'),
  post_to_chat: z
    .unknown()
    .optional()
    .meta({
      type: 'object',
      properties: { reply_to: { type: 'string', minLength: 1, maxLength: 80 } },
      additionalProperties: false,
    }),
  idempotency_key: bodyKey,
});
const revisionOnly = writeBody(revisionBody);
/** The body of each change to an existing task. */
export const bodies = {
  update: writeBody({ ...revisionBody, ...editable, title: editable.title.optional() }),
  accept: revisionOnly,
  release: revisionOnly,
  unblock: revisionOnly,
  reopen: revisionOnly,
  block: writeBody({
    ...revisionBody,
    reason: words('reason', 4000),
    blocked_on: reference('blocked_on'),
  }),
  complete: writeBody({ ...revisionBody, result: words('result', 12000) }),
  archive: writeBody({ ...revisionBody, archived: choice('archived') }),
};
export type Action = keyof typeof bodies;
export type Body<A extends Action> = z.output<(typeof bodies)[A]>;

export const taskKey = {
  max: 160,
  field: 'idempotency_key',
  description:
    'Required in either this header or body idempotency_key (at least one must be present); ' +
    'when both are supplied they must match. Reuse only for the same method, path and payload.',
};
export const taskCompact = compact
  .meta({ type: 'string', enum: ['0', '1'], default: '0' })
  .describe(
    '1 returns TaskReceipt for writes or TaskCompact for reads/lists, omitting full text and repeated metadata. ' +
      'Reads include nonempty excerpts up to 240 characters; use a full read before doing work. Omitted/0 keeps existing full responses. ' +
      'Presentation only: does not change the idempotency hash or original retry snapshot. Invalid/duplicate values fail before writes.',
  );
export const taskPath = z.object({ id: z.string().regex(/^tsk_[A-Za-z0-9_-]{1,76}$/) });
export const writes =
  'The saved UTF-8 task snapshot is bounded to 60,000 bytes. Supply the current expected_revision and an idempotency_key in the JSON body or Idempotency-Key header. ' +
  'Exact retries keep the original payload, revision and key and return replayed:true without duplicate history or alerts. ' +
  'changed describes the original operation even when replayed:true. Stale revisions return 409 task_conflict with current_revision; reread and reconcile before a new write. ' +
  'A changed payload cannot reuse a key. Access is rechecked on reads, writes and retries. No operation acknowledges a chat delivery or proves the host is running.';
// MCP arguments. Tasks are one shared record; adapters do not infer ownership from prose.
export const toolTaskCompact = {
  compact: z
    .boolean()
    .optional()
    .describe(
      'Return state, ownership, deadlines, access and revision with less bookkeeping. ' +
        'Reads include short text excerpts; writes omit text already submitted. Use a full read before doing work.',
    ),
};
export const toolTaskWrite = {
  ...toolTaskCompact,
  expected_revision: z.int().min(1).max(9007199254740989),
  idempotency_key: z.string().min(1).max(160),
};
const toolTaskCursor = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((value) => /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n);
export const toolTaskPage = {
  after: toolTaskCursor.optional(),
  limit: z.int().min(1).max(50).optional(),
};
export const toolTaskFields = {
  title: z.string().min(1).max(160),
  description: z.string().max(12000).optional(),
  requested_to: identifier.nullable().optional(),
  available_to_agents: z
    .boolean()
    .optional()
    .describe(
      'Make an open task claimable by any eligible agent; requires requested_to:null. ' +
        'Conversation tasks stay within current members; standalone tasks are shared with all active workspace agents.',
    ),
  due_at: z.string().nullable().optional(),
  due_timezone: z.string().max(100).nullable().optional(),
};
/** A task write as MCP makes it: compact is the query, the key is sent in both places, and direct hints stay with CLI senders. */
export const taskRequest = <A extends { compact?: boolean | undefined; idempotency_key: string }>(
  { compact: brief, ...body }: A,
  id?: string,
) => ({
  ...(id === undefined ? {} : { params: { id } }),
  query: { compact: flagValue(brief) },
  body,
  key: body.idempotency_key,
});
export const withoutDirect = <T extends { direct?: unknown }>({ direct: _direct, ...result }: T) =>
  result;
/** The request hash of a task write: its method, path and body without the idempotency key. */
export function digest({ request, url }: SignedIn, input: Record<string, unknown>) {
  const { idempotency_key: _key, ...payload } = input;
  return hash(canonical([request.method, url.pathname.replace(/\/$/, ''), payload]));
}

/** Every task path checks the task is readable before its body is read. */
export const admitTask = ({ env, p }: SignedIn, { id: taskId }: { id: string }) =>
  requireTask(env, p, taskId);

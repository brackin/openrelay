// Task writes: operation records, the people a write names, receipts and replays, and chat events.
import type { Env, Principal, Message, NewMessage } from '../types';
import { fail, id, sameRequest } from '../security';
import { findThread, memberOf, isMember } from '../conversations/conversation-access';
import { writeMessage, decodeMessage, directThreadId, isMessageRow, replyTopic } from '../store';
import { signalMessage } from '../messages/message-delivery';
import { reply, type SignedIn } from '../operations';
import { decode, exists, many, one, record, run, shape, text } from '../db';
import { isReceipt, optionalId, present, requireTask, snapshot, type Task } from './task-records';

// Writes. Each has an idempotency key and a request digest; its receipt makes it replayable.
type Op = { id: string; key: string; digest: string };
/** A write in progress: who makes it, the task as written and its operation. */
type Written = { env: Env; principal: Principal; task: Task; op: Op };
// A changed task also gets a history revision, and a task outside any conversation grants its participants access.
export function recordOperation(
  { env, principal, task, op }: Written,
  changed: boolean,
  action: string,
) {
  run(
    env.DB,
    `INSERT INTO workspace_task_operations(task_id,revision,id,actor_id,action,snapshot,created_at,operation_key,request_hash,changed)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
    task.id,
    task.revision,
    op.id,
    principal.id,
    action,
    JSON.stringify(task),
    new Date().toISOString(),
    op.key,
    op.digest,
    Number(changed),
  );
  if (!changed) return;
  run(
    env.DB,
    `INSERT INTO workspace_task_history(task_id,revision,operation_id,actor_id,action,snapshot,created_at)
    SELECT task_id,revision,id,actor_id,action,snapshot,created_at FROM workspace_task_operations WHERE id=?`,
    op.id,
  );
  const people = [
    ...new Set(
      [task.requester_id, task.requested_to, task.accepted_by, task.blocked_on].filter(Boolean),
    ),
  ];
  if (task.thread_id === null)
    run(
      env.DB,
      'INSERT OR IGNORE INTO workspace_task_access(task_id,principal_id) SELECT ?,value FROM json_each(?)',
      task.id,
      JSON.stringify(people),
    );
}
/** Whether `who` is active and, in a conversation, a current member or (unless `orOwner` is false) the workspace owner. */
function participant(
  env: Env,
  who: string,
  { thread, orOwner = true }: { thread: string | null; orOwner?: boolean },
) {
  return exists(
    env.DB,
    `SELECT 1 FROM principals p WHERE p.id=? AND p.active=1
    AND (? IS NULL OR ${orOwner ? "p.kind='owner' OR " : ''}${memberOf('?', 'p.id')})`,
    who,
    thread,
    thread,
  );
}
/** A person a write names must be able to take part in the task. */
export function validateTarget({ env, task }: Written, field: 'requested_to' | 'blocked_on') {
  const target = task[field];
  if (target !== null && !participant(env, target, { thread: task.thread_id }))
    fail(
      400,
      'invalid_task_context',
      `${field} must identify an active person who can participate in this task. Use a current conversation member or the workspace owner.`,
    );
}
/** The actor must be active (a member when creating, a participant when accepting) and the source message must be in the task's conversation. */
export function validateContext(
  { env, task, principal }: Written,
  actor: 'creator' | 'acceptor' | 'editor',
) {
  const thread = actor === 'editor' ? null : task.thread_id;
  if (
    !participant(env, principal.id, { thread, orOwner: actor !== 'creator' }) ||
    (task.source_message_id !== null &&
      !exists(
        env.DB,
        'SELECT 1 FROM messages WHERE id=? AND thread_id=?',
        task.source_message_id,
        task.thread_id,
      ))
  )
    fail(400, 'invalid_task_context', 'Choose active conversation members or the workspace owner.');
}
/** Signals the chat messages an operation wrote that the caller can still read; the first is the operation's own. */
async function publication(c: SignedIn, operationId: string, replayed: boolean) {
  const { env, p: principal } = c;
  const key = 'task:' + operationId;
  // In SQLite's BINARY order, [key + ':', key + ';') covers exactly the colon suffixes.
  // Keep the exact key separate so both searches use the full sender/key index.
  const rows = many(
    env.DB,
    isMessageRow,
    `SELECT * FROM (
      SELECT * FROM messages WHERE sender_id=? AND idempotency_key=?
      UNION ALL
      SELECT * FROM messages WHERE sender_id=? AND idempotency_key>=? AND idempotency_key<?
    ) ORDER BY CASE WHEN idempotency_key=? THEN 0 ELSE 1 END,seq`,
    principal.id,
    key,
    principal.id,
    key + ':',
    key + ';',
    key,
  );
  let primary: Message | undefined;
  // A receipt is not a durable permission grant. An agent who left the source
  // can still be the task requester but may no longer read its old chat card.
  for (const message of rows
    .filter((row) => findThread(env, row.thread_id, principal))
    .map(decodeMessage)) {
    await signalMessage(c, { message, replayed });
    primary ??= message;
  }
  return primary ? { message: primary } : {};
}
/** A write's result: its operation, the task as the caller sees it now (`current` decides permissions), whether the
 * operation changed the task or replays an earlier one, and its status (201 for a first creation). */
type Result = {
  operationId: string;
  task: Task;
  current?: Task;
  changed: boolean;
  replayed: boolean;
  status?: number;
};
/** The reply to a write: the task, and the messages its operation published. */
export async function receipt(
  c: SignedIn,
  compact: boolean,
  { operationId, task, current = task, changed, replayed, status = 200 }: Result,
) {
  return reply(
    {
      task: present(c, { task, current }, compact ? 'receipt' : 'full'),
      changed,
      replayed,
      ...(await publication(c, operationId, replayed)),
    },
    status,
  );
}
// Returns the earlier result of this actor's idempotency key, if any. The lookup is
// synchronous, so a concurrent retry cannot pass it before the first write commits.
export function replay(c: SignedIn, op: Op): Result | null {
  const found = one(
    c.env.DB,
    isReceipt,
    'SELECT * FROM workspace_task_operations WHERE actor_id=? AND operation_key=?',
    c.p.id,
    op.key,
  );
  if (!found) return null;
  const current = requireTask(c.env, c.p, found.task_id);
  sameRequest(found, op.digest, 'This key was already used for a different task operation.');
  return {
    operationId: found.id,
    task: snapshot(found.snapshot),
    current,
    changed: !!found.changed,
    replayed: true,
  };
}

// Chat. A task event is a normal reference message with normal durable deliveries; existing wake
// triggers cover process loss, with no task-specific queue. Call these inside the operation's transaction.
const recipientField = {
  assigned: 'requested_to',
  blocked: 'blocked_on',
  completed: 'requester_id',
} as const;
export type TaskEvent = 'created' | 'available' | keyof typeof recipientField;
/** Where an event message goes: its conversation, the message it replies to, and the DM it may open. */
type Place = { thread: string; reply: string | null; opens?: NewMessage['new_thread'] };
/** A post_to_chat card: a place in the task's conversation. */
export function card(post: unknown, task: Task): Place {
  if (task.thread_id === null || !record(post))
    fail(400, 'invalid_field', 'post_to_chat requires thread_id and an object.');
  const unknown = Object.keys(post).find((key) => key !== 'reply_to');
  if (unknown !== undefined)
    fail(400, 'invalid_field', `Unknown task field ${JSON.stringify(unknown)}.`);
  return {
    thread: task.thread_id,
    reply:
      post.reply_to === undefined ? task.source_message_id : optionalId(post.reply_to, 'reply_to'),
  };
}
/** The topic a reply joins: a group topic's root. A reply in a direct conversation joins none. */
function replyRoot(env: Env, reply: string, thread: string) {
  const topic = replyTopic(env.DB, reply, thread);
  if (!topic) fail(404, 'not_found', 'Source message not found in this conversation.');
  return topic.kind === 'direct' ? undefined : topic.root;
}
function writeEvent(
  { env, principal, task, op }: Written,
  { event, recipients, suffix = '' }: { event: TaskEvent; recipients: string[]; suffix?: string },
  { thread, reply, opens }: Place,
) {
  const root = reply === null ? undefined : replyRoot(env, reply, thread);
  writeMessage(env.DB, {
    id: id('msg'),
    thread_id: thread,
    sender_id: principal.id,
    type: 'json',
    content: { kind: 'task', task_id: task.id, event },
    idempotency_key: 'task:' + op.id + suffix,
    request_hash: op.digest,
    recipients,
    mentions: recipients,
    audience: recipients.length ? 'selected' : 'review',
    ...(opens ? { new_thread: opens } : {}),
    ...(root === undefined ? {} : { reply_to: root, topic_root_id: root }),
  });
}
// An offer targets all eligible agents in ID order. Every other alert has at most one recipient.
// Fetch names in the same query, but only a private DM needs a valid name for its title.
function eventRecipients({ env, principal, task }: Written, event: TaskEvent) {
  if (event === 'created') return [];
  const offer = event === 'available';
  const target = offer ? `p.kind='agent' AND (? IS NULL OR ${memberOf('?', 'p.id')})` : 'p.id=?';
  return many(
    env.DB,
    shape({ id: text }),
    `SELECT p.id,p.name FROM principals p WHERE p.active=1 AND p.id<>? AND ${target} ORDER BY p.id`,
    principal.id,
    ...(offer ? [task.thread_id, task.thread_id] : [task[recipientField[event]]]),
  );
}

// A nonmember manager cannot post into the source. For offers the SQL has
// already checked membership for every recipient.
function eventSource({ env, principal, task }: Written, event: TaskEvent, recipients: string[]) {
  const thread = task.thread_id;
  if (thread === null || !isMember(env, thread, principal.id)) return;
  if (event !== 'available' && recipients.some((id) => !isMember(env, thread, id))) return;
  return { thread, reply: task.source_message_id };
}

const isDirectRecipient = shape({ id: text, name: text });
/** Keep an explicit card in its source, even when attention must go to a private DM. */
export function postEvent(written: Written, event: TaskEvent, placed?: Place) {
  const people = eventRecipients(written, event);
  if (!placed && !people.length) return;
  const recipients = people.map(({ id }) => id);
  const source = eventSource(written, event, recipients);
  if (source) return writeEvent(written, { event, recipients }, placed ?? source);
  if (placed) writeEvent(written, { event, recipients: [] }, placed);
  for (const person of people) {
    const { id, name } = decode(isDirectRecipient, person);
    const members = [written.principal.id, id];
    const suffix = event === 'available' ? ':available:' + id : placed ? ':attention' : '';
    writeEvent(
      written,
      { event, recipients: [id], suffix },
      {
        thread: directThreadId(members),
        reply: null,
        opens: { title: name || 'Task', members, kind: 'direct' },
      },
    );
  }
}
/** Takes back an offer that ended, because someone claimed it or it was reassigned, archived or closed: every other
 * agent's alert still waiting for it is settled, so nobody else is woken for the task or finds it in their inbox.
 * Only messages published by this task's operations are offers. An ordinary
 * forwarded card can have identical JSON and even a similar key. Seek the
 * operation's sender/key range, then verify the original request digest. */
export function withdrawOffer({ env, principal, task }: Written) {
  run(
    env.DB,
    `UPDATE deliveries INDEXED BY deliveries_message SET settled=1,acked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE acked_at IS NULL AND recipient_id<>? AND message_seq IN (
      SELECT m.seq FROM workspace_task_operations op CROSS JOIN messages m
      WHERE op.task_id=? AND m.sender_id=op.actor_id
        AND m.idempotency_key>='task:'||op.id AND m.idempotency_key<'task:'||op.id||';'
        AND m.request_hash=op.request_hash AND m.type='json'
        AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.kind')='task'
          AND json_extract(m.content,'$.task_id')=op.task_id
          AND json_extract(m.content,'$.event')='available' END)`,
    principal.id,
    task.id,
  );
}

// Task writes: operation records, the people a write names, receipts and replays, and chat events.
import type { Env, Principal, Message, NewMessage } from '../types';
import { fail, id, sameRequest } from '../security';
import { findThread, memberOf, isMember } from '../conversations/conversation-access';
import { writeMessage, decodeMessage, directThreadId, isMessageRow, replyTopic } from '../store';
import { signalMessage } from '../messages/message-delivery';
import { reply, type SignedIn } from '../operations';
import { exists, many, one, record, run, shape, text } from '../db';
import {
  isReceipt,
  optionalId,
  present,
  project,
  requireTask,
  snapshot,
  type Task,
} from './task-records';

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
    const recipients = many(
      env.DB,
      shape({ recipient_id: text }),
      `SELECT recipient_id FROM deliveries WHERE message_seq=? AND wake_requested=1${replayed ? ' AND acked_at IS NULL' : ''}`,
      message.seq,
    ).map((row) => row.recipient_id);
    await signalMessage(c, { message, recipients, replayed });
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
      task: present(project(c, task, current), compact ? 'receipt' : 'full'),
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
type TaskEvent = 'created' | 'assigned' | 'available' | 'blocked' | 'completed';
/** An event for its recipients, with a key suffix when one operation posts several. Before posting, recipients may
 * name anyone (or no one); the posted message goes to the active ones other than the actor. */
export type Alert<Recipient = string> = {
  event: TaskEvent;
  recipients: Recipient[];
  suffix?: string;
};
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
  { event, recipients, suffix = '' }: Alert,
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
/** The active people among `people`, other than the actor, in ID order. */
function activeRecipients({ env, principal }: Written, people: (string | null)[]) {
  return many(
    env.DB,
    shape({ id: text }),
    'SELECT id FROM principals WHERE active=1 AND id<>? AND id IN (SELECT value FROM json_each(?)) ORDER BY id',
    principal.id,
    JSON.stringify(people),
  ).map((row) => row.id);
}
/** Where an event without a card goes: the task's conversation when the actor and the first recipient are members,
 * else a private DM, so a participant who left or a human manager observing is never added to the conversation. */
function placeFor({ env, principal, task }: Written, first: string, recipients: string[]): Place {
  if (
    task.thread_id !== null &&
    isMember(env, task.thread_id, principal.id) &&
    isMember(env, task.thread_id, first)
  )
    return { thread: task.thread_id, reply: task.source_message_id };
  const name =
    one(env.DB, shape({ name: text }), 'SELECT name FROM principals WHERE id=?', first)?.name ?? '';
  return {
    thread: directThreadId([principal.id, first]),
    reply: null,
    opens: { title: name || 'Task', members: [principal.id, ...recipients], kind: 'direct' },
  };
}
/** Posts one event for its active recipients. A card stays in its conversation; otherwise the event is placed by placeFor. */
export function postEvent(written: Written, alert: Alert<string | null>, placed?: Place) {
  const recipients = activeRecipients(written, alert.recipients);
  const [first] = recipients;
  const message = { ...alert, recipients };
  if (placed === undefined) {
    if (first !== undefined) writeEvent(written, message, placeFor(written, first, recipients));
    return;
  }
  if (first === undefined || isMember(written.env, placed.thread, first))
    return writeEvent(written, message, placed);
  // An owner may be requested from an agent-only discussion without joining it: one quiet
  // card in the source and one private attention delivery, both from the same operation.
  writeEvent(written, { ...message, recipients: [] }, placed);
  postEvent(written, { event: alert.event, recipients: [first], suffix: ':attention' });
}
/** Alerts the agents who may claim a newly available task: its conversation's agents there, or each one privately,
 * since standalone availability is an explicit sharing choice, not enrollment in a channel. */
export function postAvailable(written: Written, placed?: Place) {
  const { env, principal, task } = written;
  const agents = many(
    env.DB,
    shape({ id: text }),
    `SELECT p.id FROM principals p WHERE p.active=1 AND p.kind='agent' AND p.id<>?
    AND (? IS NULL OR ${memberOf('?', 'p.id')}) ORDER BY p.id`,
    principal.id,
    task.thread_id,
    task.thread_id,
  ).map((row) => row.id);
  if (
    placed !== undefined ||
    (task.thread_id !== null && isMember(env, task.thread_id, principal.id))
  )
    return postEvent(written, { event: 'available', recipients: agents }, placed);
  for (const agent of agents)
    postEvent(written, { event: 'available', recipients: [agent], suffix: ':available:' + agent });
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

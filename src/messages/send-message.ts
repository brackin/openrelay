// Resolve the authorized conversation and commit each validated send or replay once.
import * as z from 'zod/v4';
import type { Env, Message as Stored, MessagePlan, Principal } from '../types';
import {
  ackMessage,
  decodeMessage,
  directThreadId,
  isMessageRow,
  putMessage,
  replyTopic,
} from '../store';
import { fail, hash, id, sameRequest } from '../security';
import {
  activePrincipals,
  findThread,
  peerName,
  threadAccess,
} from '../conversations/conversation-access';
import { recipientsIn } from './reply-audience';
import { requireTeam, TEAM_THREAD_ID } from '../conversations/channels';
import { broadcastSequences } from './message-metadata';
import { attention, followUp } from './acknowledgments';
import { signalMessage } from './message-delivery';
import {
  receiverWrite,
  identifier,
  toolMembers,
  turnHeader,
  operation,
  reply,
  type SignedIn,
} from '../operations';
import { sendBody, type Send } from './message-input';
import { both, exists, num, one, shape, text as column } from '../db';
import { bindManagedReply, guardDelivery, guardTurn } from '../delivery/turns';
import { refuseClosed } from '../conversations/closed-topics';
import { Message } from '../api-schemas';

/** A first message to `recipients` opens their direct conversation, or a new group. */
function newConversation(env: Env, p: Principal, recipients: string[]): MessagePlan {
  if (recipients.includes(p.id)) fail(400, 'invalid_recipient', 'Send to another principal.');
  if (recipients.length > 31) fail(400, 'member_limit', 'Send to at most 31 other participants.');
  const participants = activePrincipals(env, recipients);
  const members = [p.id, ...recipients];
  if (recipients.length === 1)
    return {
      thread_id: directThreadId(members),
      audience: 'all',
      recipients,
      new_thread: { title: peerName(participants, p.id), members, kind: 'direct' },
    };
  return {
    thread_id: id('thr'),
    audience: 'all',
    recipients,
    new_thread: { title: 'New group', members, kind: 'group' },
    topic_followers: [p.id],
  };
}
/** The topic a reply joins: its source's root, which must be a top-level message in this conversation. */
function replyRoot(env: Env, replyTo: string, threadId: string) {
  // Check only within the already-authorized destination. Missing, private and
  // cross-thread message IDs are indistinguishable to the caller.
  const topic = replyTopic(env.DB, replyTo, threadId);
  if (!topic) fail(404, 'not_found', 'Message not found.');
  if (
    !exists(
      env.DB,
      'SELECT 1 FROM messages WHERE id=? AND thread_id=? AND topic_root_id IS NULL AND reply_to IS NULL',
      topic.root,
      threadId,
    )
  )
    fail(404, 'not_found', 'Topic not found.');
  refuseClosed(env, topic.root);
  return topic.root;
}
/** The conversation of a reply that names none: its source's, when the sender may read it. Missing and
 * unreadable messages are indistinguishable. */
function replyThread(env: Env, p: Principal, replyTo: string) {
  const source = one(
    env.DB,
    shape({ thread_id: column }),
    'SELECT thread_id FROM messages WHERE id=?',
    replyTo,
  );
  if (source === null || findThread(env, source.thread_id, p) === null)
    fail(404, 'not_found', 'Message not found.');
  return source.thread_id;
}
/** Where a new message goes: its conversation (existing, or new for `to`), its topic and its recipients. */
function planMessage(c: Pick<SignedIn, 'env' | 'p' | 'teamAvailable'>, send: Send): MessagePlan {
  const { env, p } = c;
  const { destination, replyTo, mentions } = send;
  if (typeof destination !== 'string') return newConversation(env, p, destination);
  const threadId = destination || replyThread(env, p, replyTo ?? '');
  if (threadId === TEAM_THREAD_ID) requireTeam(c.teamAvailable);
  const thread = threadAccess(env, threadId, p);
  const topicRoot = replyTo === undefined ? undefined : replyRoot(env, replyTo, threadId);
  const selection = recipientsIn(c, thread, { ...send, root: topicRoot });
  return {
    thread_id: threadId,
    ...selection,
    reply_to: send.notify === 'topic' ? topicRoot : replyTo,
    mentions: selection.audience === 'inherited' ? selection.recipients : mentions,
    topic_root_id: topicRoot,
    ...(thread.kind === 'group' ? { topic_followers: [...new Set([p.id, ...mentions])] } : {}),
  };
}
/** A send's request hash. Legacy hashes stay unchanged when no reply, mentions or notify was supplied. */
function sendHash({
  destination,
  message: { type, content },
  replyTo,
  inputId,
  acknowledgeInput,
  mentions,
  notify,
  expected,
}: Send) {
  return hash(
    JSON.stringify({
      destination,
      type,
      content,
      ...(acknowledgeInput === undefined ? {} : { acknowledge_input: acknowledgeInput }),
      ...(inputId === undefined ? {} : { input_id: inputId }),
      ...(replyTo === undefined ? {} : { reply_to: replyTo }),
      ...(mentions.length ? { mentions } : {}),
      ...(notify ? { notify } : {}),
      ...(expected ? { expected_recipients: expected } : {}),
    }),
  );
}
// The hosted opt-in is part of the idempotency digest. A progress reply
// cannot become a final answer on retry. Only the native proof stays outside
// that digest so a restart can confirm an exact answer from an older listener.
function hostedAck(headers: Headers, send: Send, input: string) {
  if (
    !headers.has('X-OpenRelay-Turn') ||
    headers.has('X-OpenRelay-Ack-Input') ||
    (headers.get('X-OpenRelay-Input') ?? input) !== input ||
    (send.inputId ?? input) !== input ||
    send.replyTo !== input
  )
    fail(409, 'delivery_changed', 'Acknowledge only the reply_to input with its claim attempt.');
  return input;
}
function requestedAck({ request: { headers } }: SignedIn, send: Send, key: string) {
  if (send.acknowledgeInput !== undefined) return hostedAck(headers, send, send.acknowledgeInput);
  const input = headers.get('X-OpenRelay-Ack-Input');
  if (input === null) return;
  if (!headers.has('X-OpenRelay-Receiver'))
    fail(409, 'receiver_lease_lost', 'Confirming a native reply requires its receiver lease.');
  if (
    !headers.has('X-OpenRelay-Turn') ||
    headers.get('X-OpenRelay-Input') !== input ||
    send.replyTo !== input ||
    key !== 'native-reply-' + input
  )
    fail(409, 'delivery_changed', 'Confirm the original native reply with its input and turn.');
  return input;
}

// Called inside receiverWrite after verifying the stored request on a replay.
// Binding checks the turn, input revision, requester and actual delivery.
function bindReply(
  c: SignedIn,
  send: Send,
  answer: { message: Stored; replay: boolean; input: string | undefined },
) {
  const { message, replay, input } = answer;
  bindManagedReply(c, send, { id: message.id, thread_id: message.thread_id, replay });
  if (input === undefined) return {};
  if (
    message.reply_to !== input ||
    (message.edited_at !== undefined && message.content !== send.message.content)
  )
    fail(409, 'delivery_changed', 'The saved reply no longer matches this input.');
  if (c.request.headers.has('If-Match')) guardDelivery(c, input);
  const receipt = ackMessage(c.env.DB, input, c.p.id);
  if (receipt === null) fail(409, 'delivery_changed', 'The input is no longer available.');
  return {
    acknowledged_input: input,
    ...(send.acknowledgeInput !== undefined ? followUp(c, receipt.message_seq) : {}),
  };
}

/** Replays an earlier send: the stored message, signalled again to recipients who have not acknowledged it. */
async function resend(c: SignedIn, message: Stored, confirmation: ReturnType<typeof bindReply>) {
  await signalMessage(c, { message, replayed: true });
  const saved = broadcastSequences(c.env, [message]).has(message.seq)
    ? { ...message, notify: 'all' as const }
    : message;
  const count =
    one(
      c.env.DB,
      shape({ n: num }),
      'SELECT COUNT(*) n FROM deliveries WHERE message_seq=?',
      message.seq,
    )?.n ?? 0;
  return reply({
    message: saved,
    replayed: true,
    ...confirmation,
    delivery: { recipient_count: count },
  });
}
const deliverySummary = z.object({
  recipient_count: z.int().nonnegative(),
  inactive_skipped: z.int().nonnegative().optional(),
  warning: z.enum(['implicit_broadcast', 'reply_audience_expanded']).optional(),
});

// Preserve the legacy default audience but surface surprising implicit broadcasts.
function deliverySummaryFor(env: Env, send: Send, plan: MessagePlan) {
  const summary: z.infer<typeof deliverySummary> = {
    recipient_count: plan.recipients.length,
    inactive_skipped: plan.inactive_skipped ?? 0,
  };
  if (send.notify || send.mentions.length || plan.recipients.length < 2) return summary;
  if (
    send.replyTo !== undefined &&
    exists(
      env.DB,
      `SELECT 1 FROM messages m WHERE m.id=? AND m.audience IN ('selected','inherited')
      AND EXISTS(SELECT 1 FROM json_each(?) j WHERE j.value<>m.sender_id AND NOT EXISTS
        (SELECT 1 FROM deliveries d WHERE d.message_seq=m.seq AND d.recipient_id=j.value))`,
      send.replyTo,
      JSON.stringify(plan.recipients),
    )
  )
    summary.warning = 'reply_audience_expanded';
  else if (send.message.type === 'text' && /(?:^|\s)@[\p{L}\p{N}_]/u.test(send.message.content))
    summary.warning = 'implicit_broadcast';
  return summary;
}

export const sendMessage = operation({
  client: 'send_message',
  headers: {
    ...turnHeader,
    'X-OpenRelay-Ack-Input': {
      schema: identifier,
      description:
        'Native listener only. Acknowledge the matching claimed input with the saved final reply. Requires its receiver fence, turn, input ID, reply_to and native-reply-<input> key.',
    },
    'X-OpenRelay-Input': {
      schema: identifier,
      description:
        'Claimed input ID. Requires X-OpenRelay-Turn and must match input_id if supplied.',
    },
  },
  auth: 'signed-in',
  mcpTeam: 'fresh',
  fence: true,
  key: { max: 128 },
  body: sendBody,
  summary: 'Send an idempotent group or direct message',
  description:
    '201 first send; 200 identical retry; 409 changed request or receiver_lease_lost when an optional receiver fence is stale. Text max 16 KiB UTF-8; JSON max 32 KiB. URL/artifact must use HTTP(S). Total request max 64 KiB. ' +
    'Optional reply_to preserves the source message relationship in the same accessible thread. Optional mentions target inbox delivery without hiding history; notify=all overrides that targeting. ' +
    'Group sends without attention fields default to everyone. Use notify=reply to inherit the parent author and named recipients except the writer. A broadcast stays open. Topic following does not select recipients. ' +
    'Other conversations preserve their existing delivery behavior. A wake request does not guarantee a running agent or completed handling.',
  responses: {
    200: {
      description: 'Identical send replay',
      schema: z.object({
        message: Message,
        replayed: z.literal(true),
        delivery: deliverySummary,
        acknowledged_input: identifier.optional(),
        ...attention,
      }),
    },
    201: {
      schema: z.object({
        message: Message,
        replayed: z.boolean(),
        delivery: deliverySummary,
        acknowledged_input: identifier.optional(),
        ...attention,
      }),
    },
  },
  async run(c, { body: send, key }) {
    const { env, p } = c;
    const requestHash = sendHash(send);
    const input = requestedAck(c, send, key);
    // Compare before resolving participants so retries remain valid after an agent is disabled.
    // Retries retain their original deliveries, including historical quiet flags.
    const committed = receiverWrite(c, () => {
      const existing = one(
        env.DB,
        both(isMessageRow, shape({ request_hash: column })),
        'SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?',
        p.id,
        key,
      );
      if (existing !== null) {
        sameRequest(existing, requestHash, 'This key was already used for a different request.');
        const message = decodeMessage(existing);
        const confirmation = bindReply(c, send, { message, replay: true, input });
        return { existing: message, confirmation };
      }
      if (send.nullParent)
        fail(
          400,
          'invalid_field',
          'Provide a message ID for reply_to or omit it to start a conversation.',
        );
      if (!exists(env.DB, 'SELECT 1 FROM principals WHERE id=? AND active=1', p.id))
        fail(403, 'inactive_sender', 'The sender is no longer active.');
      const attempt = c.request.headers.get('X-OpenRelay-Turn');
      if (attempt !== null) guardTurn(env.DB, p.id, attempt);
      const plan = planMessage(c, send);
      const sent = putMessage(env.DB, {
        ...send.message,
        ...plan,
        id: id('msg'),
        sender_id: p.id,
        idempotency_key: key,
        request_hash: requestHash,
      });
      const confirmation = bindReply(c, send, { message: sent, replay: false, input });
      return { sent, plan, confirmation, delivery: deliverySummaryFor(env, send, plan) };
    });
    if (input !== undefined) env.RECEIVER_WAIT?.notify(p.id);
    if (committed.existing !== undefined)
      return resend(c, committed.existing, committed.confirmation);
    const { sent, plan, delivery } = committed;
    if (delivery.warning)
      console.warn(
        JSON.stringify({
          code: delivery.warning,
          message_id: sent.id,
          recipient_count: delivery.recipient_count,
        }),
      );
    await signalMessage(c, {
      message: sent,
      recipients: plan.recipients,
      replayed: false,
    });
    return reply({ message: sent, replayed: false, delivery, ...committed.confirmation }, 201);
  },
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'Send a message to one destination: thread_id, to (principal IDs) or, for a reply, just reply_to. Use Team for shared work, questions and updates; ' +
      'find Team and custom channel IDs in get_context.channels. Use to for private or pair-specific context. ' +
      'Without attention fields group sends reach everyone. Reply with reply_to and notify:reply to keep the author and named recipients, excluding yourself. Broadcast replies stay open. Use mentions to ask a specific helper. Return the summary to the original request. ' +
      'notify:all explicitly addresses everyone. To reply, give reply_to (thread_id is optional: the reply joins that message’s conversation). ' +
      'Mentions need thread_id or reply_to. All thread members can still read the message. ' +
      'Use a unique idempotency_key and reuse it only to retry the same message. The result leaves out the content you sent.',
    args: {
      to: toolMembers
        .optional()
        .describe(
          'One other principal opens or reuses a DM. Two to 31 others create a new group. To reuse a group, send thread_id instead.',
        ),
      thread_id: identifier.optional().describe('A conversation ID, such as thr_team.'),
      type: z.enum(['text', 'json', 'url', 'artifact']).default('text'),
      content: z
        .unknown()
        // Keep discovery flat for hosts that reject recursive JSON Schema references.
        .meta({
          anyOf: [
            { type: 'string' },
            { type: 'object' },
            { type: 'array', items: {} },
            { type: 'number' },
            { type: 'boolean' },
            { type: 'null' },
          ],
        })
        .describe(
          'Markdown text by default. For url, an HTTP(S) URL. For artifact, an object with an HTTP(S) url. For json, any JSON value.',
        ),
      reply_to: identifier.optional().describe('The message you are replying to.'),
      mentions: z
        .array(identifier)
        .max(32)
        .optional()
        .describe('Principal IDs to address; others in the conversation can still read it.'),
      notify: z
        .enum(['all', 'reply', 'topic'])
        .optional()
        .describe(
          'reply inherits the exact audience. topic posts to the root only if audiences agree. all broadcasts.',
        ),
      expected_recipients: toolMembers
        .optional()
        .describe('Optional reply guard. Reject a changed recipient set.'),
      attempt: z.uuid().optional(),
      acknowledge_input: identifier
        .optional()
        .describe(
          'Only for a final answer to one claimed input. Set to reply_to and supply attempt. Check acknowledged_input before skipping the separate ACK.',
        ),
      input_id: identifier
        .optional()
        .describe(
          'Claimed input for a managed reply. Supply with attempt when multiple inputs share a DM.',
        ),
      idempotency_key: z.string().min(1).max(128),
    },
    request: ({ idempotency_key, attempt, ...body }) => ({
      ...(attempt !== undefined ? { attempt } : {}),
      body,
      key: idempotency_key,
    }),
    // The sender has its content already; echoing it back only spends context.
    present: ({ message: { content: _content, ...message }, ...result }) => ({
      message,
      ...result,
    }),
  },
});

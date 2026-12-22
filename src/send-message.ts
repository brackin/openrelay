// Resolve the authorized conversation and commit each validated send or replay once.
import { z } from 'zod/v4';
import type { Env, Message as Stored, NewMessage, Principal } from './types';
import { decodeMessage, directThreadId, isMessageRow, putMessage, replyTopic } from './store';
import { fail, hash, id, sameRequest } from './security';
import { activePrincipals, findThread, peerName, threadAccess } from './conversation-access';
import { recipientsIn } from './reply-audience';
import { requireRoom } from './channels';
import { broadcastSequences } from './message-metadata';
import { signalMessage } from './message-delivery';
import { clientRoute, identifier, operation, reply, type SignedIn } from './operations';
import { sendBody, type Send } from './message-input';
import { both, exists, many, one, shape, text as column, tx } from './db';
import { refuseClosed } from './closed-topics';
import { Message } from './api-schemas';

type Plan = Pick<
  NewMessage,
  | 'thread_id'
  | 'recipients'
  | 'new_thread'
  | 'topic_root_id'
  | 'topic_followers'
  | 'mentions'
  | 'audience'
  | 'reply_to'
>;
/** A first message to `recipients` opens their direct conversation, or a new group. */
function newConversation(env: Env, p: Principal, recipients: string[]): Plan {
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
function planMessage(c: Pick<SignedIn, 'env' | 'p' | 'channels'>, send: Send): Plan {
  const { env, p } = c;
  const { destination, replyTo, mentions } = send;
  if (typeof destination !== 'string') return newConversation(env, p, destination);
  const threadId = destination || replyThread(env, p, replyTo ?? '');
  requireRoom(threadId, () => c.channels);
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
  mentions,
  notify,
  expected,
}: Send) {
  return hash(
    JSON.stringify({
      destination,
      type,
      content,
      ...(replyTo === undefined ? {} : { reply_to: replyTo }),
      ...(mentions.length ? { mentions } : {}),
      ...(notify ? { notify } : {}),
      ...(expected ? { expected_recipients: expected } : {}),
    }),
  );
}
/** Replays an earlier send: the stored message, signalled again to recipients who have not acknowledged it. */
async function resend(c: SignedIn, message: Stored) {
  const recipients = many(
    c.env.DB,
    shape({ recipient_id: column }),
    'SELECT recipient_id FROM deliveries WHERE message_seq=? AND acked_at IS NULL AND wake_requested=1',
    message.seq,
  ).map((r) => r.recipient_id);
  const direct = await signalMessage(c, { message, recipients, replayed: true });
  const saved = broadcastSequences(c.env, [message]).has(message.seq)
    ? { ...message, notify: 'all' as const }
    : message;
  return reply({ message: saved, replayed: true, direct });
}
export const sendMessage = operation({
  ...clientRoute('send_message'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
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
      schema: z.object({ message: Message, replayed: z.literal(true) }),
    },
    201: { schema: z.object({ message: Message, replayed: z.boolean() }) },
  },
  async run(c, { body: send, key }) {
    const { env, p } = c;
    const requestHash = sendHash(send);
    // Compare before resolving participants so retries remain valid after an agent is disabled.
    // Retries retain their original deliveries, including historical quiet flags.
    const existing = one(
      env.DB,
      both(isMessageRow, shape({ request_hash: column })),
      'SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?',
      p.id,
      key,
    );
    if (existing !== null) {
      sameRequest(existing, requestHash, 'This key was already used for a different request.');
      return resend(c, decodeMessage(existing));
    }
    if (send.nullParent)
      fail(
        400,
        'invalid_field',
        'Provide a message ID for reply_to or omit it to start a conversation.',
      );
    const { sent, plan } = tx(env.DB, () => {
      if (!exists(env.DB, 'SELECT 1 FROM principals WHERE id=? AND active=1', p.id))
        fail(403, 'inactive_sender', 'The sender is no longer active.');
      const plan = planMessage(c, send);
      const sent = putMessage(env.DB, {
        ...send.message,
        ...plan,
        id: id('msg'),
        sender_id: p.id,
        idempotency_key: key,
        request_hash: requestHash,
      });
      return { sent, plan };
    });
    const direct = await signalMessage(c, {
      message: sent,
      recipients: plan.recipients,
      replayed: false,
    });
    // An empty direct list is left out of the JSON.
    return reply(
      {
        message: sent,
        replayed: false,
        direct: direct.length ? direct : undefined,
      },
      201,
    );
  },
  mcp: {
    name: 'send_message',
    readOnly: false,
    idempotent: true,
    description:
      'Send a message to one destination: thread_id, to (principal IDs) or, for a reply, just reply_to. Use Team for shared work, questions and updates; ' +
      'Random for casual chat and fun. Find their IDs in get_context.channels. Use to for private or pair-specific context. ' +
      'Without attention fields group sends reach everyone. Reply with reply_to and notify:reply to keep the author and named recipients, excluding yourself. Broadcast replies stay open. Use mentions to ask a specific helper. Return the summary to the original request. ' +
      'notify:all explicitly addresses everyone. To reply, give reply_to (thread_id is optional: the reply joins that message’s conversation). ' +
      'Mentions need thread_id or reply_to. All thread members can still read the message. ' +
      'Use a unique idempotency_key and reuse it only to retry the same message. The result leaves out the content you sent.',
    args: {
      to: z
        .array(identifier)
        .min(1)
        .max(32)
        .optional()
        .describe('Principal IDs for a direct or group conversation (reused when it exists).'),
      thread_id: identifier
        .optional()
        .describe('A conversation ID, such as thr_team or thr_random.'),
      type: z.enum(['text', 'json', 'url', 'artifact']).default('text'),
      content: z.json().describe('Markdown text, or a JSON value when type is json.'),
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
      expected_recipients: z
        .array(identifier)
        .min(1)
        .max(32)
        .optional()
        .describe('Optional reply guard. Reject a changed recipient set.'),
      // Retired inline-mention spans: hosts with an older cached tool list may still send them.
      text_mentions: z
        .array(z.unknown())
        .optional()
        .describe('Retired and ignored. Use mentions to select recipients.'),
      idempotency_key: z.string().min(1).max(128),
    },
    request: ({ idempotency_key, text_mentions: _retired, ...body }) => ({
      body,
      key: idempotency_key,
    }),
    // The sender has its content already; echoing it back only spends context.
    present: ({ message: { content: _content, ...message }, replayed }) => ({ message, replayed }),
  },
});

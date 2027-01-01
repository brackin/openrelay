// Validate wire data before looking up a conversation. Edits reuse the same text rule.
import { isMessageText } from '../../scripts/shared/message-text.mjs';
import * as z from 'zod/v4';
import { Message as MessageSchema } from '../api-schemas';
import { record } from '../db';
import type { MessageBody } from '../types';
import { issue, principalIds, refuse, strict, text, type Refusal } from '../operations';

export const messageTypes = z.enum(MessageSchema.shape.type.options);
type Ctx = z.core.$RefinementCtx;

export const textRefusal = {
  code: 'invalid_content',
  message: 'Text must contain 1–16384 UTF-8 bytes and at least one visible character.',
};
// Each message type has its own content rule; URLs must be absolute HTTP(S).
function textBody(content: unknown, ctx: Ctx): MessageBody | undefined {
  if (isMessageText(content)) return { type: 'text', content };
  return issue(ctx, textRefusal);
}
/** SQLite cannot read JSON nested past 1000 levels, and real content needs far fewer. */
const MAX_DEPTH = 100;
const nestsWithin = (value: unknown, depth: number): boolean =>
  typeof value !== 'object' ||
  value === null ||
  (depth > 0 && Object.values(value).every((child) => nestsWithin(child, depth - 1)));
const tooDeep = {
  code: 'invalid_content',
  message: `Content may nest at most ${MAX_DEPTH} levels.`,
};
function jsonBody(content: unknown, ctx: Ctx): MessageBody | undefined {
  if (!nestsWithin(content, MAX_DEPTH)) return issue(ctx, tooDeep);
  if (content !== undefined && Buffer.byteLength(JSON.stringify(content)) <= 32768)
    return { type: 'json', content };
  return issue(ctx, {
    code: 'invalid_content',
    message: 'JSON content is required and must fit in 32 KiB.',
  });
}
/** `value` as a trimmed absolute HTTP(S) URL of at most 2048 characters. */
function httpUrl(value: unknown, ctx: Ctx): string | undefined {
  const link = text('content URL', 2048).safeParse(value);
  if (!link.success)
    return issue(ctx, {
      code: 'invalid_field',
      message: 'content URL must be a nonempty string of at most 2048 characters.',
    });
  let protocol: string;
  try {
    protocol = new URL(link.data).protocol;
  } catch {
    return issue(ctx, { code: 'invalid_url', message: 'Provide an absolute HTTP(S) URL.' });
  }
  if (!['https:', 'http:'].includes(protocol))
    return issue(ctx, { code: 'invalid_url', message: 'Only HTTP(S) URLs are supported.' });
  return link.data;
}
function urlBody(content: unknown, ctx: Ctx): MessageBody | undefined {
  const url = httpUrl(content, ctx);
  return url === undefined ? undefined : { type: 'url', content: url };
}
// The artifact keeps its URL as sent; only the check trims it.
function artifactBody(content: unknown, ctx: Ctx): MessageBody | undefined {
  if (!nestsWithin(content, MAX_DEPTH)) return issue(ctx, tooDeep);
  const artifact = record(content) ? content : undefined;
  if (httpUrl(artifact?.url, ctx) === undefined || typeof artifact?.url !== 'string')
    return undefined;
  return { type: 'artifact', content: { ...artifact, url: artifact.url } };
}
const bodyRules = { text: textBody, json: jsonBody, url: urlBody, artifact: artifactBody };
/** Why a send's destination does not fit its other fields: at most one of thread_id and to, neither only for
 * a reply (which joins its source's conversation), and replies and mentions only in an existing conversation. */
function destinationProblem({
  thread_id,
  to,
  reply_to = null,
  mentions = [],
}: {
  thread_id?: string | undefined;
  to?: string[] | undefined;
  reply_to?: string | null | undefined;
  mentions?: string[] | undefined;
}): Refusal | undefined {
  if (thread_id !== undefined && to !== undefined)
    return { code: 'invalid_destination', message: 'Use thread_id or to, not both.' };
  if (thread_id === undefined && to === undefined && reply_to === null)
    return {
      code: 'invalid_destination',
      message:
        'Give thread_id (a conversation), to (1–32 principal IDs) or reply_to (a message to reply to).',
    };
  return to === undefined ? undefined : newConversationProblem(reply_to, mentions);
}
/** A send to new recipients starts a conversation, so it cannot reply or mention. */
function newConversationProblem(replyTo: string | null, mentions: string[]): Refusal | undefined {
  if (mentions.length > 0)
    return { code: 'invalid_mentions', message: 'Mentions require an existing conversation.' };
  if (replyTo !== null)
    return {
      code: 'invalid_destination',
      message: 'Omit to when replying. Use reply_to with an optional matching thread_id.',
    };
  return undefined;
}

function attentionProblem(b: z.output<typeof sendFields>): Refusal | undefined {
  if (
    (b.notify === 'reply' || b.notify === 'topic') &&
    (b.reply_to == null || b.mentions !== undefined)
  ) {
    return {
      code: 'invalid_notify',
      message:
        'Use reply or topic with reply_to and no mentions. To choose specific recipients, send mentions instead.',
    };
  }
  if (b.expected_recipients && b.reply_to == null) {
    return {
      code: 'invalid_destination',
      message: 'expected_recipients requires reply_to.',
    };
  }
  return undefined;
}
const sendFields = strict(
  {
    type: refuse(
      z
        .string()
        .refine((value) => !!value.trim() && value.length <= 16)
        .transform((value, ctx) => {
          const type = messageTypes.safeParse(value.trim());
          if (type.success) return type.data;
          issue(ctx, {
            code: 'invalid_type',
            message: 'Message type must be text, json, url, or artifact.',
          });
          return z.NEVER;
        }),
      {
        code: 'invalid_field',
        message: 'type must be a nonempty string of at most 16 characters.',
      },
    ).meta({ enum: messageTypes.options }),
    content: z.unknown().optional(),
    thread_id: text('thread_id', 80).optional(),
    to: principalIds('to').optional(),
    acknowledge_input: text('acknowledge_input', 80)
      .optional()
      .describe(
        'For a completed managed answer, the claimed reply_to ID to acknowledge in the same commit. Requires X-OpenRelay-Turn.',
      ),
    input_id: text('input_id', 80)
      .optional()
      .describe('Claimed input for a managed reply. Requires X-OpenRelay-Turn.'),
    reply_to: text('reply_to', 80)
      .nullable()
      .optional()
      .describe(
        'For new sends, supply a source message ID or omit reply_to. Null is accepted only on legacy retries. Without thread_id, the reply joins its source’s conversation. ' +
          'Use notify=reply to inherit the exact parent’s audience.',
      ),
    // An empty list is the same as none.
    mentions: refuse(
      z
        .array(text('mentions', 80))
        .max(32)
        .meta({ minItems: 0, uniqueItems: true })
        .transform((values) => [...new Set(values)].sort()),
      { code: 'invalid_field', message: 'mentions must contain 1–32 principal IDs.' },
    )
      .optional()
      .describe(
        'Optional active member IDs to notify. Group history remains visible to every member.',
      ),
    expected_recipients: principalIds('expected_recipients')
      .optional()
      .describe('Reject the reply if the displayed recipient IDs changed.'),
    notify: refuse(z.enum(['all', 'reply', 'topic']), {
      code: 'invalid_notify',
      message: 'Choose reply for the message, topic for its discussion, or all for everyone.',
    })
      .optional()
      .describe(
        'Use reply to inherit the exact audience, topic to continue at its root when the audiences agree, or all for everyone.',
      ),
  },
  () => ({
    code: 'invalid_field',
    message:
      'Unknown message field. Use reply_to for the parent message ID and mentions for recipient IDs.',
  }),
);
/** A send: its message, destination (an existing thread or new recipients), reply and attention. */
export const sendBody = sendFields
  .transform((b, ctx) => {
    const message = bodyRules[b.type](b.content, ctx);
    if (message === undefined) return z.NEVER;
    const problem = destinationProblem(b) ?? attentionProblem(b);
    if (problem !== undefined) {
      issue(ctx, problem);
      return z.NEVER;
    }
    return {
      message,
      // An empty thread ID stands for the reply source's conversation, resolved with access.
      destination: b.thread_id ?? b.to ?? '',
      inputId: b.input_id,
      acknowledgeInput: b.acknowledge_input,
      replyTo: b.reply_to ?? undefined,
      // Old clients used null to replay a top-level post. Only accept a matching replay.
      nullParent: b.reply_to === null,
      mentions: b.mentions ?? [],
      notify: b.notify,
      expected: b.expected_recipients,
    };
  })
  .meta({
    required: ['type', 'content'],
    oneOf: [
      { required: ['thread_id'], not: { required: ['to'] } },
      { required: ['to'], not: { required: ['thread_id'] } },
      {
        required: ['reply_to'],
        not: { anyOf: [{ required: ['thread_id'] }, { required: ['to'] }] },
      },
    ],
  });
export type Send = z.output<typeof sendBody>;

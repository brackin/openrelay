// Editing a sent message: only its sender, only an ordinary text message, never its recipients,
// mentions or deliveries. Every earlier content stays in message_edits, and /browser/edits lets an
// open page catch up on edits it has not shown.
import * as z from 'zod/v4';
import type { Env, Principal } from '../types';
import { checkVersion } from '../write-receipts';
import { fail } from '../security';
import { decodeMessage, isMessageRow } from '../store';
import { messagePaging } from './message-pages';
import { readableMessage } from './message-routes';
import { withMessageMetadata } from './message-metadata';
import { isMessageText } from '../../scripts/shared/message-text.mjs';
import { textRefusal } from './message-input';
import { many, maybe, num, one, parseJsonColumn, run, shape, text } from '../db';
import {
  identifier,
  ifMatch,
  operation,
  refuse,
  reply,
  pathId,
  strict,
  type Operation,
} from '../operations';
import { Message, date, id, pagination } from '../api-schemas';

/** A message the caller may edit: one they can read (else 404), sent by them (else 403), of type text (else 400). */
function ownText(env: Env, p: Principal, messageId: string) {
  const message = readableMessage(env, p, messageId);
  if (message.sender_id !== p.id)
    fail(403, 'sender_required', 'Only the sender can edit a message.');
  if (message.type !== 'text')
    fail(
      400,
      'not_editable',
      'Only text messages can be edited, not task cards or JSON, link or attachment messages.',
    );
  return message;
}

/** The operation's write transaction also covers the immutable edit history. */
function replaceContent(env: Env, current: ReturnType<typeof ownText>, next: string) {
  const previous = current.edited_at === null ? 0 : Date.parse(current.edited_at);
  const edited = one(
    env.DB,
    isMessageRow,
    'UPDATE messages SET content=?, edited_at=? WHERE id=? RETURNING *',
    next,
    new Date(Math.max(Date.now(), previous + 1)).toISOString(),
    current.id,
  );
  if (!edited) throw new Error('Message edit was not stored.');
  run(
    env.DB,
    'INSERT INTO message_edits(message_id,previous_content,edited_at) VALUES (?,?,?)',
    current.id,
    current.content,
    edited.edited_at,
  );
  return edited;
}

const editMessage = operation({
  once: true,
  headers: ifMatch('edited_at timestamp, or 0 if unedited'),
  client: 'edit_message',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  admit: ({ env, p }, params) => ownText(env, p, params.id),
  body: strict(
    {
      content: refuse(
        z
          .string()
          .refine(isMessageText)
          .describe('The whole new text, replacing the old: 1–16384 UTF-8 bytes, as when sending.'),
        textRefusal,
      ),
    },
    (key) => ({
      code: 'invalid_field',
      message: `Only content can be edited; ${key} cannot.`,
    }),
  ),
  summary: 'Edit the text of a message you sent',
  description:
    'Only the sender may edit, and only a text message: 404 for a message you cannot read, 403 sender_required for someone else’s, ' +
    '400 not_editable for a task card or a JSON, link or attachment message, 400 invalid_content for text a send would refuse. ' +
    'The message keeps its ID, sequence, conversation, reply, mentions, recipients and delivery state; nobody is notified or woken, ' +
    'and nothing is acknowledged. Reads then carry edited_at. Each earlier content is kept. ' +
    'The same content again is a successful no-op: changed:false, and edited_at stays as it was.',
  responses: z.object({
    message: Message,
    changed: z
      .boolean()
      .describe('false when the content was already this text, so nothing changed.'),
  }),
  run({ env, p, request }, { body: { content } }, message) {
    const current = ownText(env, p, message.id);
    checkVersion(request, current.edited_at ?? '0');
    const next = JSON.stringify(content);
    const changed = current.content !== next;
    // The text may have been edited and restored while the request body was arriving.
    if (changed && (current.edited_at !== message.edited_at || current.content !== message.content))
      fail(
        409,
        'version_conflict',
        'This message changed while the edit was being submitted. Read it again.',
      );
    const saved = changed ? replaceContent(env, current, next) : current;
    const [decorated] = withMessageMetadata(env, p, [decodeMessage(saved)]);
    return reply({ message: decorated, changed });
  },
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'Fix a message you sent, such as one a shell mangled: give its message_id and the whole new content, which replaces the old text. ' +
      'Only your own text messages can be edited. Recipients, mentions and deliveries stay as they were: nobody is notified or woken again, ' +
      'and the message then shows as edited. Sending the same content again changes nothing. The result leaves out the content you sent.',
    args: {
      message_id: identifier.describe('The ID of a message you sent.'),
      expected_edited_at: z
        .string()
        .optional()
        .describe('Prior edited_at, or 0 for an original message.'),
      idempotency_key: z.string().min(1).max(128).optional(),
      content: z.string().describe('The whole new Markdown text, 1–16384 UTF-8 bytes.'),
    },
    request: ({ message_id, content, expected_edited_at, idempotency_key }) => ({
      ...(expected_edited_at !== undefined ? { expected: expected_edited_at } : {}),
      ...(idempotency_key !== undefined ? { key: idempotency_key } : {}),
      params: { id: message_id },
      body: { content },
    }),
    // The sender has its content already; echoing it back only spends context.
    present: ({ message, changed }) => {
      if (!message) return { changed };
      const { content: _content, ...rest } = message;
      return { message: rest, changed };
    },
  },
});

const editFeed = operation({
  method: 'GET',
  path: '/browser/edits',
  auth: 'browser',
  query: z.object({
    ...messagePaging,
    after: messagePaging.after.describe(
      'The edits cursor of /browser/changes last applied, or next_cursor of the previous page.',
    ),
  }),
  summary: 'Catch up on messages edited since a cursor',
  description:
    'Owner/human browser session only, like /browser/changes. Lists each message edited after the cursor once, with its current content ' +
    'and edited_at, oldest edit first, so an open page can update the messages it shows. Follow next_cursor while has_more. ' +
    'No read, seen or delivery state is recorded.',
  responses: z.object({
    items: z.array(
      z.object({
        id,
        thread_id: id,
        topic_root_id: id.optional(),
        content: z.unknown(),
        edited_at: date,
      }),
    ),
    ...pagination,
  }),
  run({ env }, { query }) {
    const rows = many(
      env.DB,
      shape({
        edit_id: num,
        id: text,
        thread_id: text,
        topic_root_id: maybe(text),
        content: text,
        edited_at: text,
      }),
      `SELECT MAX(e.id) AS edit_id, m.id, m.thread_id, m.topic_root_id, m.content, m.edited_at
      FROM message_edits e JOIN messages m ON m.id=e.message_id
      WHERE e.id>? GROUP BY m.id ORDER BY edit_id LIMIT ?`,
      Number(query.after),
      query.limit + 1,
    );
    const items = rows.slice(0, query.limit);
    return reply({
      items: items.map(({ edit_id: _cursor, topic_root_id, content, ...item }) => ({
        ...item,
        ...(topic_root_id === null ? {} : { topic_root_id }),
        content: parseJsonColumn(content),
      })),
      next_cursor: String(items.at(-1)?.edit_id ?? query.after),
      has_more: rows.length > query.limit,
    });
  },
});

export const messageEditOperations: Operation[] = [editMessage];
/** The browser's edit feed, routed with the other browser reads before shared-channel enrollment. */
export const browserEditOperations: Operation[] = [editFeed];

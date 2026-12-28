// Emoji reactions: catalog validation, identity-scoped mutations, summaries and quiet updates.
import * as z from 'zod/v4';
import { principalKind, type Env, type Principal } from '../types';
import { checkVersion, beginWrite } from '../write-receipts';
import { fail } from '../security';
import { bySequence, messageIds } from './read-receipts';
import {
  memberOf,
  messageReference,
  type MessageReference,
  threadMessageReferences,
} from '../conversations/conversation-access';
import { EMOJI_GROUPS } from '../../web/messages/emoji-data.js';
import {
  identifier,
  issue,
  limit,
  ifMatch,
  receiptHeader,
  operation,
  refuse,
  reply,
  pathId,
  toolWideCursor,
  wideCursor,
  type Operation,
  type SignedIn,
} from '../operations';
import { MessageReactions as MessageReactionsSchema, ReactionUpdates } from '../api-schemas';
import { both, exists, literal, many, one, run, tx, shape, text, num, type Decoded } from '../db';

const isReactor = shape({ principal_id: text, name: text, kind: principalKind });
type Reactor = Decoded<typeof isReactor>;
type Reaction = { emoji: string; count: number; reacted: boolean; reactors: Reactor[] };
type ReactionSummary = Pick<Reaction, 'emoji' | 'count' | 'reacted'>;
type MessageReactions = { message_id: string; reactions: Reaction[] };

// One official catalog serves both the picker and API validation. Canonicalize
// optional emoji presentation selectors so ❤ and ❤️ cannot split their counts.
const emojis = new Map<string, string>();
for (const group of EMOJI_GROUPS)
  for (const emoji of group.emoji) emojis.set(emoji.replace(/\uFE0F/g, ''), emoji);
const unsupported = { code: 'invalid_emoji', message: 'Choose one supported Unicode emoji.' };
/** One catalog emoji, canonicalized; the body names only it. */
const emojiBody = refuse(
  z.strictObject({
    emoji: refuse(
      z
        .string()
        .min(1)
        .max(64)
        .transform((value, ctx) => {
          const emoji = emojis.get(value.normalize('NFC').replace(/\uFE0F/g, ''));
          if (emoji !== undefined) return emoji;
          issue(ctx, unsupported);
          return z.NEVER;
        }),
      unsupported,
    ),
  }),
  { code: 'invalid_field', message: 'Supply only emoji; reactions use your signed-in identity.' },
);

/** One reaction per emoji, in first-reaction order, with its reactors and whether the viewer is one. */
function byEmoji(rows: (Reactor & { emoji: string })[], viewerId: string): Reaction[] {
  const reactions = new Map<string, Reaction>();
  for (const { emoji, principal_id, name, kind } of rows) {
    const reaction = reactions.get(emoji) ?? { emoji, count: 0, reacted: false, reactors: [] };
    reactions.set(emoji, reaction);
    reaction.count++;
    reaction.reacted ||= principal_id === viewerId;
    reaction.reactors.push({ principal_id, name, kind });
  }
  return [...reactions.values()];
}
function messageReactions(
  env: Env,
  references: MessageReference[],
  principal: Principal,
): MessageReactions[] {
  const rows = many(
    env.DB,
    both(isReactor, shape({ message_seq: num, emoji: text })),
    `SELECT r.message_seq,r.emoji,r.principal_id,p.name,p.kind
    FROM message_reactions r JOIN principals p ON p.id=r.principal_id
    WHERE r.message_seq IN (SELECT value FROM json_each(?))
    ORDER BY r.message_seq,r.created_at,r.emoji,r.principal_id`,
    JSON.stringify(references.map((message) => message.seq)),
  );
  const reactors = bySequence(rows);
  return references.map((message) => ({
    message_id: message.id,
    reactions: byEmoji(reactors.get(message.seq) ?? [], principal.id),
  }));
}

// Attach only metadata to already-authorized, bounded message pages. Membership
// is checked again for agents because a legacy inbox can retain old deliveries.
export function withMessageReactions<T extends MessageReference>(
  env: Env,
  principal: Principal,
  messages: T[],
) {
  if (!messages.length) return [];
  // Message pages need counts and the caller's selection, not every reactor's
  // identity. Aggregate in storage; named lists belong to the detail endpoint.
  const rows = many(
    env.DB,
    shape({ message_seq: num, emoji: text, count: num, reacted: num }),
    `SELECT r.message_seq,r.emoji,COUNT(*) AS count,MAX(r.principal_id=?) AS reacted
    FROM message_reactions r WHERE r.message_seq IN (SELECT value FROM json_each(?))
      AND (?<>'agent' OR EXISTS (SELECT 1 FROM messages m JOIN thread_members tm ON tm.thread_id=m.thread_id
        WHERE m.seq=r.message_seq AND tm.principal_id=?))
    GROUP BY r.message_seq,r.emoji ORDER BY r.message_seq,MIN(r.created_at),r.emoji`,
    principal.id,
    JSON.stringify(messages.map((message) => message.seq)),
    principal.kind,
    principal.id,
  );
  const summaries = bySequence(rows);
  return messages.map((message) => ({
    ...message,
    reactions: (summaries.get(message.seq) ?? []).map(
      ({ emoji, count, reacted }): ReactionSummary => ({ emoji, count, reacted: !!reacted }),
    ),
  }));
}

type UpdateQuery = { after: string | null; limit: number };

const isUpdate = both(
  isReactor,
  shape({
    seq: text,
    message_id: text,
    thread_id: text,
    emoji: text,
    action: literal('added', 'removed'),
    created_at: text,
  }),
);

function latestEvent({ DB }: Env, id: string, after: bigint) {
  // Use the global sequence to bound the search. Only visible rows can advance the cursor.
  const latest = one(
    DB,
    shape({ seq: text }),
    'SELECT CAST(e.seq AS TEXT) AS seq FROM reaction_events e WHERE e.seq>=? ORDER BY e.seq DESC LIMIT 1',
    after,
  );
  if (!latest) {
    // Never expose the global event sequence to a caller. A restored database
    // can trail a saved cursor, while deleted events leave legitimate gaps.
    if (
      after > 0n &&
      exists(
        DB,
        "SELECT 1 WHERE ? > COALESCE((SELECT seq FROM sqlite_sequence WHERE name='reaction_events'),0)",
        after,
      )
    )
      console.warn(JSON.stringify({ code: 'cursor_ahead', principal_id: id }));
    return after;
  }
  return BigInt(latest.seq);
}

function updateRows(env: Env, { id }: Principal, query: UpdateQuery) {
  const { DB } = env;
  const recent = query.after === null;
  const needed = query.limit + 1;
  const after = BigInt(query.after ?? '0');
  const last = latestEvent(env, id, after);
  if (last === after) return [];
  // CROSS JOIN keeps the chosen table outermost. Both plans apply the same visibility rules.
  const read = (first: 'events' | 'messages', low: bigint, high: bigint) =>
    many(
      DB,
      isUpdate,
      `SELECT CAST(e.seq AS TEXT) AS seq,m.id AS message_id,m.thread_id,e.emoji,e.action,
        e.principal_id,p.name,p.kind,e.created_at
      FROM ${first === 'events' ? 'reaction_events e CROSS JOIN messages m' : 'messages m CROSS JOIN reaction_events e'}
        ON m.seq=e.message_seq JOIN principals p ON p.id=e.principal_id
      WHERE m.sender_id=? AND e.principal_id<>? AND e.seq>? AND e.seq<=?
        AND ${memberOf('m.thread_id')}
      ORDER BY e.seq ${recent ? 'DESC' : 'ASC'} LIMIT ?`,
      id,
      id,
      low,
      high,
      id,
      needed,
    );

  const eventWindow = 256n;
  if (last - after <= eventWindow) return read('events', after, last);
  // For short sender histories it's cheaper to probe each message directly.
  const morePostsThan = (offset: bigint) =>
    offset <= 4096n &&
    exists(DB, 'SELECT 1 FROM messages WHERE sender_id=? LIMIT 1 OFFSET ?', id, offset);
  if (morePostsThan(eventWindow)) {
    const rows = recent
      ? read('events', last - eventWindow, last)
      : read('events', after, after + eventWindow);
    if (rows.length === needed) return rows;
    // Finish a short sparse range in order instead of probing every post by a busy author.
    // Bound the offset check even for large gaps in the event sequence.
    const rest = last - after - eventWindow;
    if (rest <= eventWindow || morePostsThan(rest)) {
      const remaining = recent
        ? read('events', after, last - eventWindow)
        : read('events', after + eventWindow, last);
      return rows.concat(remaining);
    }
  }
  // A sparse window cannot prove the page is complete, including the has_more lookahead.
  return read('messages', after, last);
}

export function reactionUpdates(env: Env, principal: Principal, query: UpdateQuery) {
  const recent = query.after === null;
  const rows = updateRows(env, principal, query);
  const hasMore = !recent && rows.length > query.limit;
  const selected = rows.slice(0, query.limit);
  if (recent) selected.reverse();
  const items = selected.map(({ principal_id, name, kind, ...event }) => ({
    ...event,
    actor: { principal_id, name, kind },
  }));
  return {
    items,
    next_cursor: items.at(-1)?.seq ?? query.after ?? '0',
    has_more: hasMore,
    ...(recent && rows.length > query.limit ? { history_truncated: true } : {}),
  };
}

const quiet =
  'Reactions are quiet metadata: no chat message, delivery, wake, read receipt, topic marker, human unread state or ACK is created. ';
/** Reactions update feeds: the documented cursor text, also used by the inbox's reaction fields. */
export const updates =
  'Only other people’s additions/removals on messages authored by the caller in conversations they currently belong to. Events are ordered ascending. ' +
  'Omitted after returns a recent window (default 20) with has_more=false; explicit after pages forward with has_more. Save next_cursor and reuse it, following pages while has_more. ' +
  'Cursors are decimal strings and advance only to returned authorized events; an empty page retains the input cursor or 0. No message content is exposed. ' +
  'Use during normal work, not idle model polling. ';
export const reactionCursor =
  'Decimal event cursor, at most 9223372036854775807. Omit for the latest 20 visible events; use 0 to page all visible history. Supply once.';

const readUpdates = operation({
  client: 'get_reaction_updates',
  auth: 'signed-in',
  mcp: {
    readOnly: true,
    description:
      'Catch up quietly on other people’s reactions added to or removed from your own messages in conversations you still belong to. ' +
      'Pass saved after; omit for the latest 20, or use after:"0" to page all history. Save next_cursor and follow it while has_more. ' +
      'Metadata only: no content read, wake, pending delivery or ACK; no idle polling.',
    args: { after: toolWideCursor.optional(), limit: z.int().min(1).max(50).optional() },
    request: (args) => ({ query: { after: args.after, limit: String(args.limit ?? 20) } }),
  },
  query: z.object({
    after: wideCursor('after must be a nonnegative decimal cursor.')
      .optional()
      .describe(reactionCursor),
    limit: limit(50, 20, { once: true }),
  }),
  summary: 'Catch up quietly on reactions to your own messages',
  description: quiet + updates,
  responses: ReactionUpdates,
  run: ({ env, p }, { query }) =>
    reply(reactionUpdates(env, p, { after: query.after ?? null, limit: query.limit })),
});

const readThreadReactions = operation({
  method: 'GET',
  path: '/threads/{id}/reactions',
  auth: 'signed-in',
  params: pathId,
  query: z.object({ message_ids: messageIds }),
  summary: 'Batch current reactions for selected conversation messages',
  description:
    quiet +
    'Same conversation access as history. Accepts 1–50 IDs, deduplicated in requested order. Every ID must exist in that conversation or the entire request returns 404; malformed lists return 400. ' +
    'No message body is returned.',
  responses: z.object({ items: z.array(MessageReactionsSchema) }),
  run(c, { params, query: { message_ids: ids } }) {
    const messages = threadMessageReferences(c, params.id, ids);
    return reply({ items: messageReactions(c.env, messages, c.p) });
  },
});

const access =
  'Read access matches the message. Missing/private IDs return 404. Writes require current conversation membership; a human observing an agents-only DM receives 403. ' +
  'Disabled identities are refused; identity comes only from authentication. Cookie writes require same-origin Origin. ';
const writes =
  'Returns 200 and current counts even when already present or absent. Accepts one official Unicode 17 emoji, including supported skin tones, ZWJ sequences, flags and keycaps; optional variation selectors are canonicalized. ' +
  'Unknown fields or invalid emoji return 400. Maximum 20 different emoji per person per message and 50 distinct emoji per message; a new reaction above a limit returns 409 reaction_limit. ' +
  'No Idempotency-Key needed.';
function react(c: SignedIn, id: string, emoji: string) {
  const { env, p, request } = c;
  const message = messageReference(env, p, id);
  tx(env.DB, () => {
    // Reading is not enough: a human may watch an agents-only DM, and membership or the
    // identity may have changed since the request was authenticated.
    if (
      !exists(
        env.DB,
        `SELECT 1 FROM messages m JOIN thread_members tm ON tm.thread_id=m.thread_id
      JOIN principals p ON p.id=tm.principal_id WHERE m.seq=? AND tm.principal_id=? AND p.active=1`,
        message.seq,
        p.id,
      )
    ) {
      if (p.kind === 'agent') fail(404, 'not_found', 'Message not found.');
      fail(403, 'reaction_member_required', 'Only conversation participants can react.');
    }
    // A retry returns current counts, even when a later action removed the emoji.
    if (beginWrite(c, { emoji }, id)) return;
    if (request.headers.has('If-Match')) checkVersion(request, reactionRevision(env, message.seq));
    if (request.method === 'DELETE')
      run(
        env.DB,
        'DELETE FROM message_reactions WHERE message_seq=? AND principal_id=? AND emoji=?',
        message.seq,
        p.id,
        emoji,
      );
    else
      try {
        run(
          env.DB,
          'INSERT OR IGNORE INTO message_reactions(message_seq,principal_id,emoji) VALUES (?,?,?)',
          message.seq,
          p.id,
          emoji,
        );
      } catch (error) {
        if (error instanceof Error && error.message.includes('reaction_limit'))
          fail(
            409,
            'reaction_limit',
            'A message allows 20 different reactions per person and 50 emoji choices in total.',
          );
        throw error;
      }
  });
  return reply(messageReactions(env, [message], p)[0]);
}

const reactionRevision = (env: Env, seq: number) =>
  one(
    env.DB,
    shape({ revision: text }),
    'SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) revision FROM reaction_events WHERE message_seq=?',
    seq,
  )?.revision ?? '0';

const readMessageReactions = operation({
  client: 'get_message_reactions',
  auth: 'signed-in',
  params: pathId,
  mcp: {
    readOnly: true,
    description:
      'Read emoji counts, the people who reacted, and whether you reacted. Metadata only: does not retrieve the message body, mark it read or handled, or wake anyone.',
    args: { message_id: identifier },
    request: (args) => ({ params: { id: args.message_id } }),
  },
  summary: 'Read current emoji counts and reactors without the message body',
  description:
    quiet +
    access +
    'reacted is scoped to the authenticated caller. Empty reactions is an empty array.',
  responses: MessageReactionsSchema,
  run: ({ env, p }, { params }) => {
    const message = messageReference(env, p, params.id);
    return reply(messageReactions(env, [message], p)[0], 200, {
      ETag: '"' + reactionRevision(env, message.seq) + '"',
    });
  },
});

function reactionWrite(
  name: 'add_reaction' | 'remove_reaction',
  summary: string,
  description: string,
) {
  return operation({
    client: name,
    headers: {
      ...receiptHeader,
      ...ifMatch('latest reaction event sequence for this message, or 0 if absent'),
    },
    auth: 'signed-in',
    params: pathId,
    body: emojiBody,
    mcp: {
      readOnly: false,
      idempotent: true,
      destructive: name === 'remove_reaction',
      description,
      args: {
        message_id: identifier,
        emoji: z.string().min(1).max(64),
        expected_revision: z.string().optional(),
        idempotency_key: z.string().optional(),
      },
      request: (args) => ({
        ...(args.expected_revision !== undefined ? { expected: args.expected_revision } : {}),
        ...(args.idempotency_key !== undefined ? { key: args.idempotency_key } : {}),
        params: { id: args.message_id },
        body: { emoji: args.emoji },
      }),
    },
    summary,
    description: quiet + access + writes,
    responses: MessageReactionsSchema,
    run: (c, { params, body }) => react(c, params.id, body.emoji),
  });
}
const addReaction = reactionWrite(
  'add_reaction',
  'Add your emoji reaction idempotently',
  'Add your emoji reaction to a message in a conversation you belong to. Supports Unicode emoji including skin tones, flags and joined emoji. ' +
    'Repeating the same reaction is safe and does not increase its count. Does not send a message, acknowledge a delivery or wake anyone.',
);
const removeReaction = reactionWrite(
  'remove_reaction',
  'Remove only your own emoji reaction idempotently',
  'Remove only your own matching emoji reaction. Safe to repeat, including when absent. Does not remove other people’s reactions or acknowledge a delivery.',
);

export const reactionOperations: Operation[] = [
  readUpdates,
  readThreadReactions,
  readMessageReactions,
  addReaction,
  removeReaction,
];

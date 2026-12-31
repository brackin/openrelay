// Conversation read authorization, write-membership checks, member loading and viewer DM titles.
import { isPrincipal, type Env, type Principal } from '../types';
import { isMessageRow } from '../store';
import { fail } from '../security';
import type { AccessScope } from '../operations';
import { threadKind } from '../api-schemas';
import { exists, literal, many, maybe, num, one, shape, text, type Decoded } from '../db';

const isThread = shape({
  id: text,
  title: text,
  kind: literal(...threadKind.options),
  last_message_seq: maybe(num),
});

/** SQL: `who` (a column or ?) is a member of `thread` (a column or ?). */
export const memberOf = (thread: string, who = '?') =>
  `EXISTS(SELECT 1 FROM thread_members tm WHERE tm.thread_id=${thread} AND tm.principal_id=${who})`;
export const isMember = (env: Env, thread: string, principal: string) =>
  exists(
    env.DB,
    'SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?',
    thread,
    principal,
  );

// Humans may inspect workspace conversations; agents can read only their own.
// This is read access, not permission to send or react as a non-member.
/** SQL: `principal` may read conversation `thread` (a column), and the condition's parameters. */
export function readableBy(thread: string, principal: Principal): [string, string[]] {
  return principal.kind === 'agent' ? [memberOf(thread), [principal.id]] : ['1', []];
}
export function findThread(env: Env, threadId: string, principal: Principal) {
  const [readable, params] = readableBy('threads.id', principal);
  return one(
    env.DB,
    isThread,
    `SELECT * FROM threads WHERE id=? AND ${readable}`,
    threadId,
    ...params,
  );
}

export function findRoot(env: Env, rootId: string, p: Principal) {
  const [readable, params] = readableBy('messages.thread_id', p);
  return one(
    env.DB,
    isMessageRow,
    `SELECT * FROM messages WHERE id=? AND topic_root_id IS NULL AND reply_to IS NULL AND ${readable}`,
    rootId,
    ...params,
  );
}

// Agents often guess a channel's name; the message says where real IDs come from.
const NOT_FOUND_HINT =
  ' Use a conversation ID such as thr_team (Team), or one from start, get_context or list_threads.';
export const threadAccess = (env: Env, threadId: string, principal: Principal) =>
  findThread(env, threadId, principal) ??
  fail(404, 'not_found', 'Thread not found.' + (threadId.includes('_') ? '' : NOT_FOUND_HINT));
/** As threadAccess, for routes that call threads conversations. */
export const conversationAccess = (env: Env, threadId: string, principal: Principal) =>
  findThread(env, threadId, principal) ?? fail(404, 'not_found', 'Conversation not found.');

const isReference = shape({ id: text, seq: num });
export type MessageReference = Decoded<typeof isReference>;
/** Reactions need an authorized message ID and sequence only. */
export function messageReference(env: Env, principal: Principal, id: string) {
  const [readable, params] = readableBy('m.thread_id', principal);
  const message = one(
    env.DB,
    isReference,
    `SELECT m.id,m.seq FROM messages m WHERE m.id=? AND ${readable}`,
    id,
    ...params,
  );
  if (!message) fail(404, 'not_found', 'Message not found.');
  return message;
}
/** Authorize the thread and resolve a validated ID batch in request order. */
export function threadMessageReferences({ env, p }: AccessScope, threadId: string, ids: string[]) {
  threadAccess(env, threadId, p);
  // Keep the short JSON list outermost. Otherwise SQLite can scan the conversation for every batch.
  const references = many(
    env.DB,
    isReference,
    `SELECT m.id,m.seq FROM json_each(?) j CROSS JOIN messages m ON m.id=j.value
      WHERE m.thread_id=? ORDER BY j.key`,
    JSON.stringify(ids),
    threadId,
  );
  if (references.length !== ids.length) fail(404, 'not_found', 'Message not found.');
  return references;
}

// Conversation observation does not confer permission to change its members or title.
export function requireThreadMember(env: Env, threadId: string, principal: Principal) {
  const member = exists(
    env.DB,
    `SELECT 1 FROM thread_members tm JOIN principals p ON p.id=tm.principal_id
    WHERE tm.thread_id=? AND tm.principal_id=? AND p.active=1`,
    threadId,
    principal.id,
  );
  if (!member)
    fail(403, 'thread_membership_required', 'Join this conversation before changing it.');
}

export function threadMembers(env: Env, threadId: string) {
  return many(
    env.DB,
    isPrincipal,
    `SELECT p.* FROM thread_members tm JOIN principals p ON p.id=tm.principal_id
    WHERE tm.thread_id=? ORDER BY p.created_at,p.id`,
    threadId,
  );
}

export function activePrincipals(env: Env, principalIds: string[]) {
  const results = many(
    env.DB,
    shape({ id: text, name: text }),
    `SELECT id,name FROM principals WHERE active=1 AND id IN (${principalIds.map(() => '?').join(',')})`,
    ...principalIds,
  );
  if (results.length !== principalIds.length) {
    const found = new Set(results.map((result) => result.id));
    const missing = principalIds.filter((principalId) => !found.has(principalId)).slice(0, 5);
    fail(
      400,
      'invalid_recipient',
      `All participants must be active principals; not one: ${missing.join(', ')}. Find principal IDs with start or get_context.`,
    );
  }
  return results;
}

/** The other person in a direct pair, by name. */
export function peerName(participants: { id: string; name: string }[], viewerId: string) {
  const peer = participants.find((participant) => participant.id !== viewerId);
  if (peer === undefined) throw new TypeError('A direct conversation has two participants.');
  return peer.name;
}
// A direct thread's stored title belongs to its creator's view. Participants see
// the other person's name; a workspace observer retains the stored title.
export function viewerTitle<T extends Record<string, unknown>>(
  thread: T,
  participants: { id: string; name: string }[],
  viewerId: string,
): T {
  if (thread.kind !== 'direct' || !participants.some((participant) => participant.id === viewerId))
    return thread;
  const peer = participants.find((participant) => participant.id !== viewerId);
  return peer ? { ...thread, title: peer.name } : thread;
}

// For a DM member, use the first peer in roster order. Callers join threads as
// t, check access themselves and bind the viewer ID here.
export const directTitleSql = `COALESCE((
  SELECT peer.name FROM thread_members tm JOIN principals peer ON peer.id=tm.principal_id
  WHERE tm.thread_id=t.id AND tm.principal_id<>? ORDER BY peer.created_at,peer.id LIMIT 1
),t.title)`;

// Resolve a DM title for this viewer before dropping the roster. Compact group
// reads never need to load the roster in the first place.
export function threadMetadata(
  { env, p }: AccessScope,
  current: ReturnType<typeof threadAccess>,
  compact: boolean,
) {
  const members = compact && current.kind !== 'direct' ? [] : threadMembers(env, current.id);
  const thread = viewerTitle(current, members, p.id);
  return compact
    ? { id: thread.id, title: thread.title, kind: thread.kind }
    : {
        ...thread,
        members,
        ...(current.id.startsWith('thr_channel_')
          ? one(
              env.DB,
              shape({ revision: num }),
              'SELECT revision FROM custom_channels WHERE thread_id=?',
              current.id,
            )
          : {}),
      };
}

// Permanent shared channels (Team, Random): identities, member enrollment and metadata discovery.
import type { Env, Principal } from '../types';
import { fail } from '../security';
import { findThread, threadMembers, memberOf } from './conversation-access';
import { SHARED_CHANNELS, TEAM_THREAD_ID } from './shared-channels.mjs';
import { count, exists, one, run, tx, shape, text } from '../db';
export { SHARED_CHANNELS, TEAM_THREAD_ID, isSharedChannel } from './shared-channels.mjs';

// Shared channels are permanent groups. Keep their identities and enrollment in
// one place so adding a channel never changes an existing private conversation.
type Channel = (typeof SHARED_CHANNELS)[number];

function channelCapacityError(channel: Channel) {
  return {
    thread_id: channel.id,
    code: channel.id === TEAM_THREAD_ID ? 'team_member_limit' : 'shared_channel_member_limit',
    message: `${channel.title} supports up to 32 participants. Existing private conversations remain available.`,
    status: 409,
  };
}
/** Refuses a shared channel without room. `available` lists the channels with room; it is asked only for a shared channel. */
export function requireRoom(threadId: string | null, available: () => Set<string>) {
  const channel = SHARED_CHANNELS.find((value) => value.id === threadId);
  if (channel === undefined || available().has(channel.id)) return;
  const error = channelCapacityError(channel);
  fail(error.status, error.code, error.message);
}

// Preserve historical members, exclude unused invitations, and never partially
// enroll a channel above its 32-member cap. Capacity does not block private APIs.
const eligible = "p.kind='owner' OR (p.kind='agent' AND p.active=1)";
function enrollmentSize(env: Env, channel: Channel) {
  return count(
    env.DB,
    `SELECT COUNT(*) AS n FROM (SELECT principal_id AS id FROM thread_members WHERE thread_id=?
    UNION SELECT p.id FROM principals p WHERE ${eligible})`,
    channel.id,
  );
}
// The owner needs the same projection as enrollment, including historical members.
export function fullSharedChannels(env: Env) {
  return SHARED_CHANNELS.filter((channel) => enrollmentSize(env, channel) >= 32).map(
    (channel) => channel.title,
  );
}
/** Enrolls every eligible principal in `channel`, unless that would take it past 32 members. Call inside a transaction. */
function enroll(env: Env, channel: Channel, ownerId: string) {
  if (enrollmentSize(env, channel) > 32) return false;
  run(
    env.DB,
    "INSERT OR IGNORE INTO threads(id,title,created_by,kind) VALUES (?,?,?,'group')",
    channel.id,
    channel.title,
    ownerId,
  );
  run(
    env.DB,
    `INSERT OR IGNORE INTO thread_members(thread_id,principal_id) SELECT ?,p.id FROM principals p WHERE ${eligible}`,
    channel.id,
  );
  return true;
}
export function ensureSharedChannels(env: Env): Set<string> {
  const available = new Set<string>();
  const owner = one(env.DB, shape({ id: text }), "SELECT id FROM principals WHERE kind='owner'");
  if (!owner) return available;
  for (const channel of SHARED_CHANNELS) {
    const missing = exists(
      env.DB,
      `SELECT 1 FROM principals p WHERE (${eligible})
      AND NOT ${memberOf('?', 'p.id')} LIMIT 1`,
      channel.id,
    );
    if (!missing || tx(env.DB, () => enroll(env, channel, owner.id))) available.add(channel.id);
  }
  return available;
}

/** The shared threads this caller can read, without loading their member lists. */
export function readableSharedChannels(env: Env, p: Principal, available: Set<string>) {
  const items = [],
    errors = [];
  for (const channel of SHARED_CHANNELS) {
    if (!available.has(channel.id)) {
      errors.push(channelCapacityError(channel));
      continue;
    }
    const thread = findThread(env, channel.id, p);
    if (thread) items.push(thread);
  }
  return { items, ...(errors.length ? { errors } : {}) };
}

export function sharedChannelMetadata(env: Env, p: Principal, available: Set<string>) {
  const shared = readableSharedChannels(env, p, available);
  return {
    ...shared,
    items: shared.items.map((thread) => ({ ...thread, members: threadMembers(env, thread.id) })),
  };
}

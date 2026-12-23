// @ts-check
// Each instance and agent has its own summary cursor. Never store the cursor in a profile.
import { resolve } from 'node:path';
import { readState, writeState } from '../shared/private-state.mjs';
import { pages } from './session.mjs';
import { route } from '../shared/routes.mjs';
/** Where summary state is kept: beside the profile unless set, and never the profile itself. */
function summaryStatePath() {
  const profile = process.env.OPENRELAY_CONFIG;
  const requested =
    process.env.OPENRELAY_SUMMARY_STATE || (profile ? profile + '.summary.json' : null);
  const collision = Boolean(requested && profile && resolve(requested) === resolve(profile));
  return { path: collision ? null : requested, collision };
}
/**
 * The threads the previous summary saw, and why that state could not be read, if it could not.
 * @param {string | null} path
 */
async function previousSummary(path) {
  /** @type {{ thread_ids: string[], url?: string, principal_id?: string }} */
  const empty = { thread_ids: [] };
  if (!path) return { previous: empty, reason: undefined };
  try {
    const cached = await readState(path, empty);
    if (
      !cached ||
      !Array.isArray(cached.thread_ids) ||
      !cached.thread_ids.every((id) => typeof id === 'string')
    )
      throw new Error('Invalid summary cache.');
    return { previous: cached, reason: undefined };
  } catch (error) {
    // Membership discovery is disposable; cache failures must never hide pending messages.
    return {
      previous: empty,
      reason: error.code === 'ENOENT' ? undefined : error.code || 'INVALID_CACHE',
    };
  }
}
/**
 * Saves the threads this summary saw and reports whether that worked.
 * @param {string} path
 * @param {object} state
 * @param {string | undefined} readReason
 */
async function saveSummary(path, state, readReason) {
  try {
    await writeState(path, state);
    return {
      persisted: true,
      ...(readReason ? { recovered: true, previous_read_reason: readReason } : {}),
    };
  } catch (error) {
    return {
      persisted: false,
      reason: error.code || 'CACHE_WRITE_FAILED',
      warning:
        'Messages are available, but new-chat discovery may repeat. Set OPENRELAY_SUMMARY_STATE to a writable private path.',
    };
  }
}
/** @param {import('./session.mjs').Session} session */
export async function summary(session, query = '') {
  const { request, base } = session;
  const [identity, messages, threads] = await Promise.all([
    request(route('read_me')),
    pages(session, route('check_inbox'), query),
    pages(session, route('list_threads')),
  ]);
  if (identity.principal.kind !== 'agent') throw new Error('Summary requires an Agent identity.');
  const { path, collision } = summaryStatePath();
  const { previous, reason } = await previousSummary(path);
  const seen = new Set(
    previous.url === base && previous.principal_id === identity.principal.id
      ? previous.thread_ids
      : [],
  );
  const chat = (thread) => ({
    id: thread.id,
    title: thread.title,
    kind: thread.kind,
    participants: thread.participants,
  });
  const result = {
    checked_at: new Date().toISOString(),
    agent: { id: identity.principal.id, name: identity.principal.name },
    pending_count: messages.length,
    messages,
    new_chats: threads.filter((thread) => !seen.has(thread.id)).map(chat),
    chats: threads.map(chat),
  };
  if (collision)
    result.summary_state = {
      persisted: false,
      reason: 'PROFILE_COLLISION',
      warning:
        'Summary state must use a different file from the private connection profile. Messages remain available.',
    };
  if (path)
    result.summary_state = await saveSummary(
      path,
      {
        url: base,
        principal_id: identity.principal.id,
        thread_ids: threads.map((thread) => thread.id),
      },
      reason,
    );
  return result;
}

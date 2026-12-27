// @ts-check
// Each instance and agent has its own summary cursor. Never store the cursor in a profile.
import { resolve } from 'node:path';
import { writeJSONOutput } from './reaction-cursor.mjs';
import { readState, writeState, lockCursor } from '../shared/private-state.mjs';
import { inboxMessages, pages } from './session.mjs';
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
    return { previous: empty, reason: error.code || 'INVALID_CACHE' };
  }
}
/** @param {import('./session.mjs').Session} session
 * @param {string} query
 * @param {(value:unknown)=>Promise<unknown>} project
 */
export async function summary(session, query, project) {
  const { path, collision } = summaryStatePath();
  let unlock, lockError;
  if (path) {
    try {
      unlock = await lockCursor(path);
    } catch (error) {
      lockError = error;
    }
  }
  try {
    const { request, base } = session;
    const [identity, messages, threads] = await Promise.all([
      request(route('read_me')),
      inboxMessages(session, query),
      pages(session, route('list_threads')),
    ]);
    if (identity.principal.kind !== 'agent') throw new Error('Summary requires an Agent identity.');

    const { previous, reason } = await previousSummary(path);
    const seen = new Set(
      previous.url === base && previous.principal_id === identity.principal.id
        ? previous.thread_ids
        : [],
    );
    const chats = threads.map((thread) => ({
      id: thread.id,
      title: thread.title,
      kind: thread.kind,
      participants: thread.participants,
    }));
    const result = {
      checked_at: new Date().toISOString(),
      agent: { id: identity.principal.id, name: identity.principal.name },
      pending_count: messages.length,
      messages,
      new_chats: chats.filter((chat) => !seen.has(chat.id)),
      chats,
    };
    if (collision)
      result.summary_state = {
        persisted: false,
        reason: 'PROFILE_COLLISION',
        warning:
          'Summary state must use a different file from the private connection profile. Messages remain available.',
      };
    const emit = async () =>
      writeJSONOutput(await project(result), process.stdout, session.compactOutput);
    if (path) {
      let publishing = false;
      try {
        if (lockError) throw lockError;
        result.summary_state = {
          persisted: true,
          ...(reason ? { recovered: true, previous_read_reason: reason } : {}),
        };
        await writeState(
          path,
          {
            url: base,
            principal_id: identity.principal.id,
            thread_ids: chats.map((chat) => chat.id),
          },
          {
            beforePublish: async () => {
              publishing = true;
              await emit();
            },
          },
        );
        return;
      } catch (error) {
        if (publishing) throw error;
        result.summary_state = {
          persisted: false,
          reason: error.code || 'CACHE_WRITE_FAILED',
          warning:
            'Messages are available, but new-chat discovery may repeat. Set OPENRELAY_SUMMARY_STATE to a writable private path.',
        };
      }
    }
    await emit();
  } finally {
    await unlock?.();
  }
}

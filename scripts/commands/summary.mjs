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
  if (!collision) return { path: requested };
  return {
    path: null,
    warning: {
      persisted: false,
      reason: 'PROFILE_COLLISION',
      warning:
        'Summary state must use a different file from the private connection profile. Messages remain available.',
    },
  };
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
      !cached.thread_ids.every((/** @type {unknown} */ id) => typeof id === 'string')
    )
      throw new Error('Invalid summary cache.');
    return { previous: cached, reason: undefined };
  } catch (error) {
    // Membership discovery is disposable; cache failures must never hide pending messages.
    return { previous: empty, reason: error.code || 'INVALID_CACHE' };
  }
}
/**
 * Publish output before advancing the cursor. A failed write before printing
 * is recoverable. Once printing starts, never print the same summary twice.
 * @typedef {{persisted: boolean, reason?: string, warning?: string, recovered?: boolean, previous_read_reason?:string}} SummaryState
 * @param {string} path
 * @param {{url: string, principal_id: string, thread_ids: string[]}} checkpoint
 * @param {{emit: (state:SummaryState) => Promise<void>, reason?: string, lockError?: unknown}} context
 */
async function publishSummary(path, checkpoint, { emit, reason, lockError }) {
  let publishing = false;
  try {
    if (lockError) throw lockError;
    await writeState(path, checkpoint, {
      beforePublish: async () => {
        publishing = true;
        await emit({
          persisted: true,
          ...(reason ? { recovered: true, previous_read_reason: reason } : {}),
        });
      },
    });
  } catch (error) {
    if (publishing) throw error;
    await emit({
      persisted: false,
      reason: error.code || 'CACHE_WRITE_FAILED',
      warning:
        'Messages are available, but new-chat discovery may repeat. Set OPENRELAY_SUMMARY_STATE to a writable private path.',
    });
  }
}

/** @param {import('./session.mjs').Session} session
 * @param {string} query
 * @param {(value:unknown)=>Promise<unknown>} project
 */
export async function summary(session, query, project) {
  const { path, warning } = summaryStatePath();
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
    /** @param {SummaryState} [state] */
    const emit = async (state) => {
      const value = state ? { ...result, summary_state: state } : result;
      await writeJSONOutput(await project(value), process.stdout, session.compactOutput);
    };
    if (path) {
      const checkpoint = {
        url: base,
        principal_id: identity.principal.id,
        thread_ids: chats.map((chat) => chat.id),
      };
      await publishSummary(path, checkpoint, { emit, reason, lockError });
    } else await emit(warning);
  } finally {
    await unlock?.();
  }
}

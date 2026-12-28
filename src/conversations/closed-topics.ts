// Closing a reply thread as complete. Only the owner may; nobody replies until the owner reopens it,
// any question waiting on the owner about it is resolved, and the agents still due to handle any of
// its messages are let go, so no one carries on its work.
import * as z from 'zod/v4';
import type { Env } from '../types';
import { checkVersion } from '../write-receipts';
import { fail } from '../security';
import { exists, many, num, one, run, shape, text, tx } from '../db';
import {
  receiverChanged,
  ifMatch,
  operation,
  refuse,
  reply,
  pathId,
  type Operation,
} from '../operations';
import { id, nullableDate } from '../api-schemas';
import { rootAccess } from './topics';
import { resolveOwnerQuestion } from './owner-questions';

function revision(env: Env, root: string) {
  return (
    one(env.DB, shape({ revision: num }), 'SELECT revision FROM topic_versions WHERE root=?', root)
      ?.revision ?? 0
  );
}

/** When the thread was closed, or null while it is open. */
const closedAt = (env: Env, rootId: string) =>
  one(
    env.DB,
    shape({ closed_at: text }),
    'SELECT closed_at FROM closed_topics WHERE topic_root_id=?',
    rootId,
  )?.closed_at ?? null;

/** A thread row as sent: `closed_at` appears only while the thread is closed, so open threads read as before. */
export const withClosedAt = <T extends { closed_at: string | null }>({ closed_at, ...row }: T) =>
  closed_at === null ? row : { ...row, closed_at };

/** A reply to a closed thread is refused: its work is done. */
export function refuseClosed(env: Env, rootId: string) {
  if (exists(env.DB, 'SELECT 1 FROM closed_topics WHERE topic_root_id=?', rootId))
    fail(
      409,
      'thread_closed',
      'The owner closed this thread as complete, so it takes no more replies. Do not continue its work; start a new message if something new comes up.',
    );
}

/** Closes a thread, resolves any question waiting on the owner about it, and settles every agent delivery
 * of its root and replies still waiting to be handled. */
function close(env: Env, rootId: string, ownerId: string) {
  resolveOwnerQuestion(env, rootId, ownerId);
  run(
    env.DB,
    'INSERT OR IGNORE INTO closed_topics(topic_root_id,closed_by) VALUES (?,?)',
    rootId,
    ownerId,
  );
  // Check each pending recipient by ID. An IN list of agents makes SQLite probe every
  // message for every agent, including archived agents who never received it.
  const settled = many(
    env.DB,
    shape({ recipient_id: text }),
    `UPDATE deliveries SET settled=1,acked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE acked_at IS NULL AND message_seq IN (SELECT seq FROM messages WHERE id=? OR topic_root_id=?)
    AND EXISTS (SELECT 1 FROM principals WHERE id=deliveries.recipient_id AND kind='agent')
    RETURNING recipient_id`,
    rootId,
    rootId,
  );
  for (const row of settled) receiverChanged(env, row.recipient_id);
}

const closeTopic = operation({
  once: true,
  headers: ifMatch('topic_revision'),
  method: 'PUT',
  path: '/topics/{id}/closed',
  auth: 'owner',
  params: pathId,
  body: z.object({
    closed: refuse(z.boolean(), { code: 'invalid_field', message: 'closed must be a boolean.' }),
  }),
  summary: 'Close a reply thread as complete, or reopen it',
  description:
    'Owner only; idempotent. While closed, replies to the thread are refused with 409 thread_closed. Closing resolves any question waiting on the owner about it and acknowledges ' +
    'every agent delivery of its root and replies still waiting to be handled, so no agent is woken to continue it. ' +
    'Reopening allows replies again; deliveries settled by closing stay settled. Missing and non-root IDs return 404.',
  responses: z.object({
    topic_root_id: id,
    closed: z.boolean(),
    closed_at: nullableDate,
    topic_revision: z.int().nonnegative(),
  }),
  run({ env, p, request }, { params, body: { closed } }) {
    const root = rootAccess(env, params.id, p);
    return tx(env.DB, () => {
      checkVersion(request, revision(env, root.id));
      if (closed) close(env, root.id, p.id);
      else run(env.DB, 'DELETE FROM closed_topics WHERE topic_root_id=?', root.id);
      return reply({
        topic_root_id: root.id,
        closed,
        closed_at: closedAt(env, root.id),
        topic_revision: revision(env, root.id),
      });
    });
  },
});

export const closedTopicOperations: Operation[] = [closeTopic];

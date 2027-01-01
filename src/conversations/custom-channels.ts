// Owner-created channels are named groups. Their messages, members and tasks
// use the same thread IDs as ordinary conversations on every client.
import * as z from 'zod/v4';
import { hasVisibleText } from '../../scripts/shared/message-text.mjs';
import { activePrincipals, readableBy, threadAccess, threadMembers } from './conversation-access';
import { num, exists, many, maybe, one, run, shape, text as column, tx, type Db } from '../db';
import {
  operation,
  principalIds,
  reply,
  pathId,
  text,
  type Operation,
  type SignedIn,
} from '../operations';
import { fail, hash, id, sameRequest } from '../security';
import { openThread } from '../store';
import { Thread } from '../api-schemas';
import { columns, isAvailable, isTask } from '../tasks/task-records';
import { recordOperation, withdrawNotices } from '../tasks/task-writes';
import type { Env, Principal } from '../types';

export const channelSummary = Thread.pick({ id: true, title: true, kind: true });

// Keep the directory independent of activity pagination. Membership is fetched
// only for the selected channel. No message text or owner receipt leaves here.
export function customChannels(env: Env, p: Principal) {
  const [readable, params] = readableBy('t.id', p);
  return many(
    env.DB,
    shape({ id: column, title: column, kind: column }),
    `SELECT t.id,t.title,t.kind FROM custom_channels c JOIN threads t ON t.id=c.thread_id
     WHERE c.name_key IS NOT NULL AND ${readable} ORDER BY c.name_key`,
    ...params,
  );
}

export const isCustomChannel = (db: Db, thread: string) =>
  exists(db, 'SELECT 1 FROM custom_channels WHERE thread_id=? AND name_key IS NOT NULL', thread);

function checkedName(db: Db, title: string, except = '') {
  const name = title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  if (
    !hasVisibleText(name) ||
    /[#\p{Cc}\p{Cf}]/u.test(title.normalize('NFKC')) ||
    title.length > 64
  )
    fail(
      400,
      'invalid_channel_name',
      'Use a channel name of up to 64 characters without # or control characters.',
    );
  if (
    name === 'team' ||
    exists(db, 'SELECT 1 FROM custom_channels WHERE name_key=? AND thread_id<>?', name, except)
  )
    fail(409, 'channel_name_taken', 'That channel name is already in use.');
  return name;
}

// Keep the uniqueness index and the group title in one write transaction.
export function renameChannel(db: Db, thread: string, title: string) {
  const name = checkedName(db, title, thread);
  run(db, 'UPDATE custom_channels SET name_key=? WHERE thread_id=?', name, thread);
}

function create(
  c: SignedIn,
  key: string,
  { title, members: invited }: { title: string; members: string[] },
) {
  const { env, p } = c,
    db = env.DB;
  const members = [...new Set([p.id, ...invited])];
  if (members.length > 32) fail(400, 'invalid_members', 'Choose up to 31 other participants.');
  const request = hash(JSON.stringify([title, members])),
    creation = hash(JSON.stringify([p.id, key]));
  const prior = one(
    db,
    shape({ thread_id: column, request_hash: column, name_key: maybe(column) }),
    'SELECT thread_id,request_hash,name_key FROM custom_channels WHERE creation_key=?',
    creation,
  );
  if (prior) {
    sameRequest(prior, request, 'This request already created a different channel.');
    if (prior.name_key === null) fail(410, 'channel_deleted', 'This channel has been deleted.');
    return { thread: prior.thread_id, replayed: true };
  }
  const name = checkedName(db, title);
  activePrincipals(env, members);
  const thread = id('thr_channel');
  openThread(db, { id: thread, createdBy: p.id, kind: 'group', title, members });
  run(
    db,
    'INSERT INTO custom_channels(thread_id,name_key,creation_key,request_hash) VALUES(?,?,?,?)',
    thread,
    name,
    creation,
    request,
  );
  return { thread, replayed: false };
}
const response = z.object({ thread: Thread, replayed: z.boolean() });
const createChannel = operation({
  method: 'POST',
  path: '/channels',
  auth: 'owner',
  key: { max: 128 },
  body: z.object({
    title: text('title', 64),
    members: z.union([z.array(z.string()).length(0), principalIds('members')]).default([]),
  }),
  summary: 'Create a named channel as the workspace owner',
  description:
    'The owner joins automatically. Choose up to 31 active participants. Workspace people can read the history. Retry the same request with the same Idempotency-Key.',
  responses: { 200: { schema: response }, 201: { schema: response } },
  run(c, { body, key }) {
    const { thread, replayed } = tx(c.env.DB, () => create(c, key, body));
    return reply(
      {
        thread: {
          ...threadAccess(c.env, thread, c.p),
          members: threadMembers(c.env, thread),
          revision:
            one(
              c.env.DB,
              shape({ revision: num }),
              'SELECT revision FROM custom_channels WHERE thread_id=?',
              thread,
            )?.revision ?? 0,
        },
        replayed,
      },
      replayed ? 200 : 201,
    );
  },
});

// Preserve tasks and their existing readers, without turning a channel-local
// offer into a workspace-wide one. Record a revision for stale editors.
function detachTasks({ env, p }: SignedIn, thread: string) {
  const db = env.DB;
  const tasks = many(
    db,
    isTask,
    `SELECT ${columns} FROM workspace_tasks t WHERE t.thread_id=?`,
    thread,
  );
  const now = new Date().toISOString();
  for (const old of tasks) {
    const task = {
      ...old,
      thread_id: null,
      source_message_id: null,
      available_to_agents: 0,
      revision: old.revision + 1,
      updated_at: now,
      updated_by: p.id,
    };
    run(
      db,
      `INSERT OR IGNORE INTO workspace_task_access(task_id,principal_id)
      SELECT ?,principal_id FROM thread_members WHERE thread_id=?`,
      task.id,
      thread,
    );
    run(
      db,
      `UPDATE workspace_tasks SET thread_id=NULL,source_message_id=NULL,available_to_agents=0,
      revision=?,updated_at=?,updated_by=? WHERE id=?`,
      task.revision,
      now,
      p.id,
      task.id,
    );
    const op = { id: id('top'), key: id('detach'), digest: hash(thread) };
    const written = { env, principal: p, task, op };
    recordOperation(written, true, 'channel_deleted');
    // Closed topics can publish an offer in DMs outside the deleted history.
    if (isAvailable(old)) withdrawNotices(written, 'available');
  }
}

// All queries use the same thread inside the deletion transaction. Reactions
// emit removal events, so they go before the event history. Sever self-links
// together before SQLite attempts to null out individual reply parents.
function clearHistory(db: Db, thread: string) {
  const ids = '(SELECT id FROM messages WHERE thread_id=?)';
  const seqs = '(SELECT seq FROM messages WHERE thread_id=?)';
  for (const table of ['owner_questions', 'closed_topics', 'topic_answer_history'])
    run(db, `DELETE FROM ${table} WHERE topic_root_id IN ${ids}`, thread);
  for (const table of ['coordination_notifications', 'message_edits'])
    run(db, `DELETE FROM ${table} WHERE message_id IN ${ids}`, thread);
  for (const table of ['deliveries', 'message_reactions', 'reaction_events'])
    run(db, `DELETE FROM ${table} WHERE message_seq IN ${seqs}`, thread);
  // Clear peer summaries before deleting messages so cascade deletes skip recomputation.
  run(db, 'DELETE FROM thread_peer_reads WHERE thread_id=?', thread);
  run(db, 'DELETE FROM topic_peer_reads WHERE thread_id=?', thread);
  run(
    db,
    'UPDATE messages SET topic_root_id=NULL,reply_to=NULL WHERE thread_id=? AND reply_to IS NOT NULL',
    thread,
  );
  run(db, 'DELETE FROM messages WHERE thread_id=?', thread);
  run(db, 'DELETE FROM thread_members WHERE thread_id=?', thread);
  run(db, 'DELETE FROM threads WHERE id=?', thread);
}

const deleteChannel = operation({
  once: true,
  method: 'DELETE',
  path: '/channels/{id}',
  auth: 'owner',
  params: pathId,
  body: z.object({
    title: text('title', 64),
    revision: z.int().nonnegative().default(0),
    last_message_seq: z.int().positive().nullable(),
  }),
  summary: 'Permanently delete a custom channel and its message history',
  description:
    'Owner only. Confirm the current name and latest message sequence. Linked tasks survive as standalone tasks. Built-in channels, groups and DMs are protected.',
  responses: z.object({ deleted: z.boolean() }),
  run(c, { params: { id: thread }, body }) {
    const db = c.env.DB;
    return tx(db, () => {
      if (!isCustomChannel(db, thread)) fail(404, 'not_found', 'Custom channel not found.');
      const current = threadAccess(c.env, thread, c.p);
      if (
        current.title !== body.title ||
        current.last_message_seq !== body.last_message_seq ||
        !exists(
          db,
          'SELECT 1 FROM custom_channels WHERE thread_id=? AND revision=?',
          thread,
          body.revision,
        )
      )
        fail(
          409,
          'channel_changed',
          'This channel changed. Review the latest messages and confirm again.',
        );
      run(db, 'UPDATE custom_channels SET name_key=NULL WHERE thread_id=?', thread);
      detachTasks(c, thread);
      clearHistory(db, thread);
      return reply({ deleted: true });
    });
  },
});
export const channelOperations: Operation[] = [createChannel, deleteChannel];

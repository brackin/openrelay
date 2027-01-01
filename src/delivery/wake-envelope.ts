// Return exactly the reserved delivery and its authorized context. Construct
// this inside receiverWrite so a failed read rolls back the claim as well.
import * as z from 'zod/v4';
import { Message, participant, id, threadKind } from '../api-schemas';
import { CoordinationPolicy } from '../status-schemas';
import { wakePolicy } from '../agents/coordination';
import { threadAccess, viewerTitle } from '../conversations/conversation-access';
import { many, one, shape, text, both } from '../db';
import { principalKind } from '../types';
import { decodeMessage, isMessageRow } from '../store';
import { withMessageMetadata } from '../messages/message-metadata';
import { recordMessageReads } from '../messages/read-receipts';
import type { SignedIn } from '../operations';
import { recordInboxCheck } from './receiving';

export const wakeEnvelope = z.object({
  membership_cursor: z.string(),
  pending_ms: z.int(),
  agent: z.object({ id, name: id }),
  message: Message,
  thread: z.object({
    id,
    kind: threadKind,
    title: z.string(),
    members: z.array(participant),
  }),
  coordination: CoordinationPolicy,
});

export function envelope(c: SignedIn, seq: number, revision: number) {
  const { p, env } = c;
  const row = one(
    env.DB,
    both(isMessageRow, shape({ sender_name: text })),
    `SELECT m.seq,m.id,m.thread_id,m.sender_id,m.type,m.content,m.created_at,m.reply_to,m.mentions,
        m.topic_root_id,m.edited_at,m.audience,p.name AS sender_name FROM messages m
        JOIN principals p ON p.id=m.sender_id WHERE m.seq=?`,
    seq,
  );
  if (!row) throw Error('Missing claimed input');
  const current = threadAccess(env, row.thread_id, p);
  // This is the roster the host needs for routing. Never load avatar blobs for a prompt.
  const members = many(
    env.DB,
    shape({ id: text, name: text, kind: principalKind }),
    `SELECT p.id,p.name,p.kind FROM thread_members tm JOIN principals p ON p.id=tm.principal_id
      WHERE tm.thread_id=? ORDER BY p.created_at,p.id`,
    current.id,
  );
  const title = viewerTitle(current, members, p.id).title;
  const input = decodeMessage({ ...row, revision });
  const [message] = withMessageMetadata(env, p, [input]);
  if (!message) throw Error('Missing claim metadata');
  const coordination = wakePolicy(env, p);
  const membership = one(
    env.DB,
    shape({ cursor: text }),
    'SELECT CAST(revision AS TEXT) cursor FROM membership_versions WHERE principal_id=?',
    p.id,
  );
  recordInboxCheck(env, p.id);
  recordMessageReads(env, p, [message]);
  return {
    membership_cursor: membership?.cursor ?? '0',
    pending_ms: Math.max(0, Date.now() - Date.parse(row.created_at)),
    agent: { id: p.id, name: p.name },
    message,
    coordination,
    thread: { id: current.id, kind: current.kind, title, members },
  };
}

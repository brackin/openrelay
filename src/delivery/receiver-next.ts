// Private listener transport. A host saves the attempt before waiting, then saves
// its message binding before invoking the model. Never hold a transaction while idle.
import * as z from 'zod/v4';
import { Message, participant, id } from '../api-schemas';
import { CoordinationPolicy } from '../status-schemas';
import { wakePolicy } from '../agents/coordination';
import { threadAccess, viewerTitle } from '../conversations/conversation-access';
import { many, exists, run, maybe, num, one, shape, text, literal, both } from '../db';
import { decodeMessage, isMessageRow } from '../store';
import { withMessageMetadata } from '../messages/message-metadata';
import { recordMessageReads } from '../messages/read-receipts';
import { authenticate, fail, hash } from '../security';
import { identifier, operation, receiverWrite, reply, type SignedIn } from '../operations';
import { reserve } from '../write-receipts';
import { claim } from './turns';
import { acquireReceiver, agentOnly, holder } from './receiver';
import { recordInboxCheck } from './receiving';

const pickup = z.object({
  holder,
  release: z.object({ holder, fence: identifier }).optional(),
  attempt: z.uuid(),
  wait_ms: z.int().min(0).max(20000).default(0),
  resume: z.boolean().default(false),
  serial: z.boolean().default(false),
  active: z.array(identifier).max(1).default([]),
});
type Pickup = z.output<typeof pickup>;
const resource = 'POST /receiver/next';
const pickupScanLimit = 64;
const vacant = (state: 'idle' | 'busy' | 'limited' | 'recover') => ({ state });
const unavailable = Symbol('lease unavailable');

// Both reads share the receiver transaction. Resolve the busy conversation
// once, even when thousands of its deliveries precede the next eligible one.
function pendingThread(c: SignedIn, id: string | undefined) {
  if (id === undefined) return undefined;
  return one(
    c.env.DB,
    shape({ thread_id: text }),
    `SELECT m.thread_id FROM messages m JOIN deliveries d ON d.message_seq=m.seq
    WHERE m.id=? AND d.recipient_id=? AND d.acked_at IS NULL`,
    id,
    c.p.id,
  )?.thread_id;
}

function candidate(c: SignedIn, originalOrAfter: string | number, excluded: string | undefined) {
  // A second isolated workspace may work on another chat while one is busy.
  // Exclude the whole conversation until its earlier delivery is acknowledged.
  return one(
    c.env.DB,
    shape({ id: text, seq: num, revision: num, attempt: maybe(text) }),
    `SELECT m.id,m.seq,COALESCE((SELECT MAX(id) FROM message_edits WHERE message_id=m.id),0) revision,w.attempt
      FROM deliveries d INDEXED BY deliveries_pending_attention JOIN messages m ON m.seq=d.message_seq
      LEFT JOIN delivery_turns w USING(recipient_id,message_seq)
      WHERE d.recipient_id=? AND d.acked_at IS NULL AND d.wake_requested=1
      ${typeof originalOrAfter === 'string' ? 'AND m.id=?' : 'AND d.message_seq>?'}
      ${excluded !== undefined ? 'AND m.thread_id<>?' : ''}
      ORDER BY d.message_seq LIMIT 1`,
    c.p.id,
    originalOrAfter,
    ...(excluded !== undefined ? [excluded] : []),
  );
}

function envelope(c: SignedIn, seq: number, revision: number) {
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
    shape({ id: text, name: text, kind: literal('agent', 'owner', 'human') }),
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

function acceptsResume(body: Pickup, digest: string) {
  return body.resume && digest === hash(JSON.stringify(body.holder));
}

function take(c: SignedIn, body: Pickup) {
  const { env, p } = c;
  const attempt = hash(body.attempt);
  const saved = one(
    env.DB,
    shape({ resource: text, request_hash: text }),
    'SELECT resource,request_hash FROM write_receipts WHERE actor=? AND operation=? AND request_key=?',
    p.id,
    resource,
    attempt,
  );
  if (saved && !acceptsResume(body, saved.request_hash)) return vacant('recover');
  // During a shared-workspace turn the next request can already be in
  // flight. Keep it parked until the preceding input is explicitly ACKed.
  const active = body.active[0];
  const blocked = pendingThread(c, active);
  if (body.serial && blocked !== undefined) return vacant('idle');
  return scan(c, body, { attempt, original: saved?.resource, blocked });
}

// Each limited claim has already settled its input. Seek past it in this
// transaction instead of making the host persist and send another ticket.
// Bound the write lock and never advance a ticket bound to a previous input.
function scan(
  c: SignedIn,
  body: Pickup,
  {
    attempt,
    original,
    blocked,
  }: { attempt: string; original: string | undefined; blocked: string | undefined },
) {
  const saved = original !== undefined;
  const running = blocked !== undefined;
  let after = 0;
  for (let n = 0; n < pickupScanLimit; n++) {
    const item = candidate(c, original ?? after, blocked);
    if (!item)
      return after ? vacant('limited') : emptyPickup(saved, body.active.length > 0, running);
    const result = reservePickup(c, body, {
      attempt,
      saved,
      item,
      working: running ? body.active[0] : undefined,
    });
    if (result.state !== 'limited' || saved) return result;
    after = item.seq;
  }
  return vacant('limited');
}

function emptyPickup(saved: boolean, active: boolean, running: boolean) {
  if (saved) return vacant('recover');
  if (active && !running) return { state: 'drained' as const };
  return vacant('idle');
}

function reservePickup(
  c: SignedIn,
  body: Pickup,
  {
    attempt,
    saved,
    item,
    working,
  }: {
    attempt: string;
    saved: boolean;
    item: NonNullable<ReturnType<typeof candidate>>;
    working: string | undefined;
  },
) {
  const { env, p } = c;
  if (saved ? item.attempt !== attempt : item.attempt !== null) return vacant('recover');
  if (
    exists(
      env.DB,
      'SELECT 1 FROM retired_receivers WHERE principal_id=? AND holder=?',
      p.id,
      body.holder,
    )
  )
    return vacant('recover');
  if (
    exists(
      env.DB,
      'SELECT 1 FROM receiver_leases WHERE principal_id=? AND holder<>? AND expires_at>?',
      p.id,
      body.holder,
      Date.now(),
    )
  )
    return vacant('busy');
  const state = claim(c, {
    item: { message_id: item.id, revision: item.revision },
    attempt,
    action: saved ? 'resume' : 'claim',
  });
  if (state === 'limited') return vacant('limited');
  if (state !== 'claimed') return vacant('recover');
  // Roll the claim back if a competing lease won while the host was waiting.
  const lease = acquireReceiver(c, body.holder, working);
  if (!lease) throw unavailable;
  if (!saved)
    reserve(env.DB, {
      actor: p.id,
      operation: resource,
      key: body.attempt,
      resource: item.id,
      body: body.holder,
    });
  return { state: 'claimed' as const, ...lease, ...envelope(c, item.seq, item.revision) };
}

function inspect(c: SignedIn, body: Pickup) {
  if (c.request.signal.aborted) fail(503, 'realtime_unavailable', 'Receiver disconnected.');
  const identity = authenticate(c.request, c.env, 'receiver');
  if (identity.tokenId !== c.identity.tokenId || identity.principal.id !== c.p.id)
    fail(401, 'unauthorized', 'Receiver identity changed.');
  const current = { ...c, identity, p: identity.principal };
  try {
    return receiverWrite(current, () => take(current, body));
  } catch (error) {
    if (error !== unavailable) throw error;
    return vacant('busy');
  }
}

function surrender(c: SignedIn, body: Pickup) {
  // A completed turn can surrender its exact fence and immediately arm
  // the next wait. An old release never affects a successor's lease.
  if (body.release) {
    if (
      body.release.holder === body.holder ||
      body.active.length ||
      c.request.headers.has('X-OpenRelay-Receiver')
    )
      fail(400, 'invalid_field', 'Only release a completed receiver before a fresh wait.');
    const current = authenticate(c.request, c.env, 'receiver');
    run(
      c.env.DB,
      'DELETE FROM receiver_leases WHERE principal_id=? AND holder=? AND fence=?',
      current.principal.id,
      body.release.holder,
      body.release.fence,
    );
  }
}

function validateAccess(c: SignedIn, body: Pickup) {
  if (c.identity.tokenKind !== 'access') fail(403, 'agent_required', 'Use an Agent access key.');
  if (body.active.length && !c.request.headers.has('X-OpenRelay-Receiver'))
    fail(409, 'receiver_lease_lost', 'An active pickup requires its lease fence.');
}

// A hint can be for the chat already in progress. Keep the same request
// parked for the rest of its original wait, without holding a transaction.
async function waitForInput(
  c: SignedIn,
  body: Pickup,
  wait: NonNullable<SignedIn['env']['RECEIVER_WAIT']>,
) {
  let remaining = body.wait_ms;
  const deadline = performance.now() + remaining;
  for (;;) {
    // Register synchronously after every empty check, including the first.
    const reason = await wait.wait(c.p.id, c.request.signal, remaining);
    if (reason === 'busy') fail(429, 'receiver_limit', 'Too many waiting receivers.');
    if (reason === 'closed') fail(503, 'realtime_unavailable', 'Receiver disconnected.');
    const result = inspect(c, body);
    if (reason !== 'work' || result.state !== 'idle' || !body.active.length) return result;
    remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return result;
  }
}

export const nextDelivery = operation({
  client: 'next_delivery',
  auth: 'signed-in',
  roles: ['agent'],
  fence: true,
  body: pickup,
  summary: 'Wait for and reserve one native listener input',
  description:
    'For managed native listeners. Save a fresh attempt and holder before waiting. A claimed result records retrieval, not completion. Resume only a lost response using its original attempt and holder. Use normal inbox recovery for an interrupted turn.',
  responses: z.union([
    z.object({ state: z.enum(['idle', 'drained', 'busy', 'recover', 'limited']) }),
    z.object({
      state: z.literal('claimed'),
      membership_cursor: z.string(),
      pending_ms: z.int(),
      agent: z.object({ id, name: id }),
      fence: id,
      expires_at: z.int(),
      message: Message,
      thread: z.object({
        id,
        kind: z.enum(['group', 'direct']),
        title: z.string(),
        members: z.array(participant),
      }),
      coordination: CoordinationPolicy,
    }),
  ]),
  admit: agentOnly,
  async run(c, { body }) {
    validateAccess(c, body);
    const wait = c.env.RECEIVER_WAIT;
    if (body.wait_ms && !wait)
      fail(501, 'realtime_unavailable', 'This server does not support waiting for a delivery.');
    surrender(c, body);
    const first = inspect(c, body);
    if (!wait || !body.wait_ms || first.state !== 'idle') return reply(first);
    return reply(await waitForInput(c, body, wait));
  },
});

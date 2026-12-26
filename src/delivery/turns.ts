// A claim is the right to start a managed turn. Reading mail never claims it.
// Do not recycle an uncertain claim on timeout: its worker may have used a tool.
import * as z from 'zod/v4';
import { exists, many, maybe, num, one, run, shape, text, type Db } from '../db';
import { fail, hash } from '../security';
import { checkVersion } from '../write-receipts';
import { receiverWrite, identifier, operation, reply, type SignedIn } from '../operations';

const input = z.object({ message_id: identifier, revision: z.int().nonnegative() });
const fields = {
  attempt: z.uuid(),
  messages: z.array(input).min(1).max(100),
  action: z.enum(['claim', 'resume', 'release', 'quiet', 'confirm']).default('claim'),
};
const result = z.enum(['claimed', 'handled', 'busy', 'limited', 'changed', 'replied', 'released']);
const version = 'COALESCE((SELECT MAX(id) FROM message_edits WHERE message_id=m.id),0)';
const changed = () =>
  fail(
    409,
    'delivery_changed',
    'The input changed or was handled. Review the delivery before continuing.',
  );

// A managed answer must reach the requester in the same conversation. Flat DMs
// have no parent, and topic replies may address the root of the same branch.
function checkAnswer(
  { env: { DB: db }, p: { id: recipient } }: SignedIn,
  input: string,
  answer: string,
) {
  if (
    !exists(
      db,
      `SELECT 1 FROM messages m JOIN threads t ON t.id=m.thread_id
    JOIN messages a ON a.thread_id=m.thread_id AND a.sender_id=?
    JOIN deliveries d ON d.message_seq=a.seq AND d.recipient_id=m.sender_id
    WHERE m.id=? AND a.id=? AND (a.reply_to=m.id OR a.reply_to=m.topic_root_id
      OR (t.kind='direct' AND a.reply_to IS NULL))`,
      recipient,
      input,
      answer,
    )
  )
    fail(
      409,
      'reply_destination_mismatch',
      'Reply to the original request and include its author.',
    );
}

// A flat DM sent from a managed turn has no reply_to. Include already answered
// inputs in the lookup so a second send cannot silently move to the next input.
export function bindManagedReply(
  c: SignedIn,
  { inputId, replyTo }: { inputId: string | undefined; replyTo: string | undefined },
  answer: { id: string; thread_id: string; replay?: boolean },
) {
  const turn = c.request.headers.get('X-OpenRelay-Turn');
  const replay = answer.replay === true;
  const supplied = c.request.headers.get('X-OpenRelay-Input');
  if (inputId !== undefined && supplied !== null && inputId !== supplied) return changed();
  const input = inputId ?? supplied ?? replyTo;
  if (turn === null) {
    if (inputId !== undefined || supplied !== null)
      fail(400, 'missing_turn', 'Supply the claim attempt with its input ID.');
    return;
  }
  if (input != null) return guardDelivery(c, input, answer.id, replay);
  const matched = directInput(c, turn, answer.thread_id);
  if (matched) guardDelivery(c, matched.id, answer.id, replay);
}
function directInput(c: SignedIn, turn: string, thread: string) {
  const candidates = many(
    c.env.DB,
    shape({ id: text }),
    `SELECT m.id FROM delivery_turns w JOIN messages m ON m.seq=w.message_seq
     JOIN threads t ON t.id=m.thread_id
     WHERE w.recipient_id=? AND w.attempt=? AND m.thread_id=? AND t.kind='direct' LIMIT 2`,
    c.p.id,
    hash(turn),
    thread,
  );
  if (candidates.length > 1)
    fail(409, 'ambiguous_input', 'Use input_id or reply_to to select the claimed message.');
  return candidates[0];
}

function turnBudget(
  db: Db,
  message: { kind: string; thread_id: string; seq: number; root: string },
  messageId: string,
) {
  if (message.kind === 'direct') {
    const parent = one(
      db,
      shape({ human_seq: num }),
      'SELECT human_seq FROM delivery_turns WHERE reply_id=?',
      messageId,
    );
    return { conversation: message.thread_id, epoch: parent?.human_seq ?? message.seq };
  }
  // Look up the root and its replies separately. A single OR can scan the
  // whole channel for each agent-only topic. Ignore later human activity.
  const { thread_id, seq, root } = message;
  const human = one(
    db,
    shape({ seq: num }),
    `SELECT MAX(seq) AS seq FROM (
       SELECT m.seq FROM messages m JOIN principals p ON p.id=m.sender_id
       WHERE m.id=? AND m.thread_id=? AND m.seq<=? AND p.kind<>'agent'
       UNION ALL
       SELECT m.seq FROM messages m JOIN principals p ON p.id=m.sender_id
       WHERE m.topic_root_id=? AND m.thread_id=? AND m.seq<=? AND p.kind<>'agent'
     ) HAVING COUNT(*)>0`,
    root,
    thread_id,
    seq,
    root,
    thread_id,
    seq,
  );
  return { conversation: root, epoch: human?.seq ?? 0 };
}

function claimInput(db: Db, recipient: string, messageId: string) {
  return one(
    db,
    shape({
      seq: num,
      thread_id: text,
      root: text,
      kind: text,
      revision: num,
      acked_at: maybe(text),
      attempt: maybe(text),
      prior: maybe(num),
      reply_id: maybe(text),
    }),
    `SELECT m.seq,m.thread_id,COALESCE(m.topic_root_id,m.id) root,t.kind,${version} revision,d.acked_at,
  w.attempt,w.revision prior,w.reply_id
  FROM messages m JOIN threads t ON t.id=m.thread_id JOIN deliveries d ON d.message_seq=m.seq
  LEFT JOIN delivery_turns w USING(recipient_id,message_seq)
  WHERE m.id=? AND d.recipient_id=? AND d.wake_requested=1`,
    messageId,
    recipient,
  );
}
function acknowledgeTurn(db: Db, recipient: string, seq: number) {
  run(
    db,
    `UPDATE deliveries SET acked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE recipient_id=? AND message_seq=? AND acked_at IS NULL`,
    recipient,
    seq,
  );
  return 'handled' as const;
}

type Claim = {
  item: z.output<typeof input>;
  attempt: string;
  action: z.output<typeof fields.action>;
};
function claim(c: SignedIn, { item, attempt, action }: Claim): z.output<typeof result> {
  const db = c.env.DB,
    recipient = c.p.id;
  const message = claimInput(db, recipient, item.message_id);
  if (!message || message.acked_at !== null) return 'handled';
  if (
    !exists(
      db,
      'SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?',
      message.thread_id,
      recipient,
    )
  )
    return 'changed';
  // An operator can reconcile an interrupted turn after reading the new input.
  if (
    action === 'release' &&
    message.attempt === attempt &&
    message.reply_id === null &&
    item.revision === message.revision
  ) {
    run(
      db,
      'DELETE FROM delivery_turns WHERE recipient_id=? AND message_seq=? AND attempt=? AND reply_id IS NULL',
      recipient,
      message.seq,
      attempt,
    );
    return 'released';
  }
  if (
    message.revision !== item.revision ||
    (message.prior !== null && message.prior !== item.revision)
  )
    return 'changed';
  if (message.reply_id !== null) {
    checkAnswer(c, item.message_id, message.reply_id);
    if (action !== 'confirm') return 'replied';
    return acknowledgeTurn(db, recipient, message.seq);
  }
  if (action === 'confirm') return 'changed';
  if (message.attempt !== null) {
    if (message.attempt !== attempt) return 'busy';
    if (action === 'resume') return 'claimed';
    if (action === 'quiet') return acknowledgeTurn(db, recipient, message.seq);
    return 'busy';
  }
  if (action !== 'claim') return 'busy';
  return reserveTurn(c, { item, attempt }, message);
}
function reserveTurn(
  { env: { DB: db }, p: { id: recipient } }: SignedIn,
  { item, attempt }: Pick<Claim, 'item' | 'attempt'>,
  message: NonNullable<ReturnType<typeof claimInput>>,
): z.output<typeof result> {
  const { conversation, epoch } = turnBudget(db, message, item.message_id);
  if (
    exists(
      db,
      'SELECT 1 FROM delivery_turns WHERE recipient_id=? AND conversation=? AND human_seq=? LIMIT 1 OFFSET 2',
      recipient,
      conversation,
      epoch,
    )
  ) {
    run(
      db,
      `UPDATE deliveries SET settled=1,acked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE recipient_id=? AND message_seq=? AND acked_at IS NULL`,
      recipient,
      message.seq,
    );
    console.warn(JSON.stringify({ code: 'turn_budget_exhausted', recipient, conversation }));
    return 'limited';
  }
  // Legacy replies carry no claim. They may be progress updates, so keep the input pending.
  if (
    exists(
      db,
      'SELECT 1 FROM messages WHERE reply_to=? AND sender_id=?',
      item.message_id,
      recipient,
    )
  )
    console.warn(
      JSON.stringify({ code: 'unlinked_reply_reclaimed', recipient, message_id: item.message_id }),
    );
  run(
    db,
    'INSERT INTO delivery_turns(recipient_id,message_seq,attempt,revision,conversation,human_seq) VALUES(?,?,?,?,?,?)',
    recipient,
    message.seq,
    attempt,
    item.revision,
    conversation,
    epoch,
  );
  return 'claimed';
}
export const claimDelivery = operation({
  client: 'claim_delivery',
  auth: 'signed-in',
  roles: ['agent'],
  fence: true,
  body: z.object(fields),
  summary: 'Reserve pending agent deliveries before automatic work',
  description:
    'Use a new attempt UUID per worker. Only claimed inputs may start. Reconcile uncertain work before releasing it. A confirmed reply needs only ACK.',
  responses: z.object({ items: z.array(z.object({ message_id: identifier, state: result })) }),
  run(c, { body }) {
    if (c.p.kind !== 'agent') fail(403, 'agent_required', 'Only agents claim deliveries.');
    const attempt = hash(body.attempt);
    if (new Set(body.messages.map((item) => item.message_id)).size !== body.messages.length)
      fail(400, 'duplicate_message', 'Provide each message only once per claim.');
    const items = receiverWrite(c, () =>
      body.messages.map((item) => ({
        message_id: item.message_id,
        state: claim(c, { item, attempt, action: body.action }),
      })),
    );
    return reply({ items });
  },
  mcp: {
    readOnly: false,
    description:
      'Before automatic work reserve pending inputs using a fresh attempt UUID and each inbox message_id and revision (0 if unedited). Only claimed inputs may start. Review replied inputs before confirming that the answer is complete. Never repeat tools on recovery. Do not resume or release uncertain work without reconciliation.',
    args: fields,
    request: (body) => ({ body }),
  },
});

// A pre-0070 database has no outstanding turns to guard. Cache only the
// upgraded state so an in-place migration takes effect on the same connection.
const upgraded = new WeakSet<Db>();
function guardManualAck(c: SignedIn, id: string) {
  const db = c.env.DB;
  if (!upgraded.has(db)) {
    if (!exists(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_turns'"))
      return;
    upgraded.add(db);
  }
  const held = one(
    db,
    shape({ revision: num, prior: maybe(num) }),
    `SELECT ${version} revision,w.revision prior FROM messages m
     JOIN deliveries d ON d.message_seq=m.seq LEFT JOIN delivery_turns w USING(recipient_id,message_seq)
     WHERE m.id=? AND d.recipient_id=? AND d.acked_at IS NULL`,
    id,
    c.p.id,
  );
  if (!held) return;
  checkVersion(c.request, held.revision);
  if (held.prior === null) return;
  // Manual reconciliation of a correction requires the reviewed revision.
  if (held.revision !== held.prior && !c.request.headers.has('If-Match'))
    fail(
      409,
      'delivery_changed',
      'Review the edited input before acknowledging with its current revision.',
    );
  console.warn(JSON.stringify({ code: 'ack_without_turn', recipient: c.p.id, message_id: id }));
}

// Run inside the reply or acknowledgment transaction, before the protected write.
export function guardDelivery(c: SignedIn, id: string, answer?: string, replay = false) {
  const attempt = c.request.headers.get('X-OpenRelay-Turn');
  const db = c.env.DB;
  if (attempt === null) return guardManualAck(c, id);
  const delivery = one(
    db,
    shape({ seq: num, revision: num, prior: num, acked_at: maybe(text), reply_id: maybe(text) }),
    `SELECT m.seq,${version} revision,w.revision prior,d.acked_at,w.reply_id FROM messages m
 JOIN deliveries d ON d.message_seq=m.seq JOIN delivery_turns w USING(recipient_id,message_seq)
 WHERE m.id=? AND d.recipient_id=? AND w.attempt=?`,
    id,
    c.p.id,
    hash(attempt),
  );
  if (!delivery || delivery.revision !== delivery.prior) return changed();
  if (answer !== undefined) checkAnswer(c, id, answer);
  else checkVersion(c.request, delivery.revision);
  if (replay) {
    if (delivery.reply_id === answer) return;
    // Adopt an exact pre-upgrade native reply only after send-message verified
    // its request digest. A matching key alone is never evidence of a reply.
    if (
      delivery.revision !== 0 ||
      answer === undefined ||
      !exists(
        db,
        'SELECT 1 FROM messages WHERE id=? AND sender_id=? AND reply_to=? AND idempotency_key=?',
        answer,
        c.p.id,
        id,
        'native-reply-' + id,
      )
    )
      changed();
  }
  if (answer !== undefined) {
    if (delivery.acked_at !== null || delivery.reply_id !== null) return changed();
    run(
      db,
      'UPDATE delivery_turns SET reply_id=? WHERE recipient_id=? AND message_seq=?',
      answer,
      c.p.id,
      delivery.seq,
    );
  }
}
export function guardTurn(db: Db, principal: string, attempt: string) {
  if (
    !exists(
      db,
      `SELECT 1 FROM delivery_turns w JOIN deliveries d USING(recipient_id,message_seq)
 JOIN messages m ON m.seq=w.message_seq WHERE w.recipient_id=? AND w.attempt=? AND d.acked_at IS NULL AND w.revision=${version}`,
      principal,
      hash(attempt),
    )
  )
    changed();
}

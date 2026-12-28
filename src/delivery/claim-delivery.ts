// The managed claim operation can also retrieve a single hinted input.
import * as z from 'zod/v4';
import { many, num, shape, text } from '../db';
import { fail, hash, validKey } from '../security';
import { identifier, operation, receiverWrite, reply, type SignedIn } from '../operations';
import { claim, turnInput, turnAction, turnResult } from './turns';
import { envelope, wakeEnvelope } from './wake-envelope';

const fields = {
  attempt: z.uuid(),
  wake_for: identifier
    .optional()
    .describe(
      'For one inbox.ready hint only, pass your previously verified agent ID and latest_message_id with revision 0. A fresh claim includes wake with the input and current instructions. Use managed start for changed or batched mail.',
    ),
  messages: z.array(turnInput).min(1).max(100),
  action: turnAction,
};

// A single-message event names an input but grants no access. Never switch
// a late or replayed hint to a different delivery. Fall back to the managed
// inbox for a burst or edit, without reserving or reading anything here.
function claimWake(c: SignedIn, item: z.output<typeof turnInput>, attempt: string) {
  // Parsing the request body may have yielded since authentication. This
  // variant returns private instructions as well as a delivery decision.
  if (!validKey(c.env, 'access', { principal: c.p.id, token: c.identity.tokenId }))
    fail(401, 'unauthorized', 'Access key is invalid, expired, or revoked.');
  const pending = many(
    c.env.DB,
    shape({ seq: num, id: text }),
    `SELECT m.seq,m.id FROM unclaimed_attention a CROSS JOIN messages m ON m.seq=a.message_seq
     WHERE a.recipient_id=? ORDER BY a.message_seq LIMIT 2`,
    c.p.id,
  );
  const [first] = pending;
  if (!first || pending.length !== 1 || first.id !== item.message_id)
    return { items: [{ message_id: item.message_id, state: 'changed' as const }] };
  const state = claim(c, { item, attempt, action: 'claim' });
  return {
    items: [{ message_id: item.message_id, state }],
    ...(state === 'claimed' ? { wake: envelope(c, first.seq, item.revision) } : {}),
  };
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
  responses: z.object({
    items: z.array(z.object({ message_id: identifier, state: turnResult })),
    wake: wakeEnvelope.optional(),
  }),
  run(c, { body }) {
    if (c.p.kind !== 'agent') fail(403, 'agent_required', 'Only agents claim deliveries.');
    const attempt = hash(body.attempt);
    if (body.wake_for !== undefined) {
      if (body.wake_for !== c.p.id)
        fail(409, 'identity_changed', 'The saved agent does not match this connection.');
      const [item] = body.messages;
      if (!item || body.messages.length !== 1 || body.action !== 'claim' || item.revision !== 0)
        fail(400, 'invalid_field', 'A wake requires one fresh claim with revision zero.');
      return reply(receiverWrite(c, () => claimWake(c, item, attempt)));
    }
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
      'For one inbox.ready message use wake_for to retrieve and reserve it together. Otherwise reserve pending inputs before automatic work using a fresh attempt UUID and each inbox message_id and revision (0 if unedited). Only claimed inputs may start. Review replied inputs before confirming that the answer is complete. Never repeat tools on recovery. Do not resume or release uncertain work without reconciliation.',
    args: fields,
    request: (body) => ({ body }),
  },
});

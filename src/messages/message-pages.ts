// Message page queries, compact sender projections and retrieval documentation.
import type { Env, Message, Page } from '../types';
import { many, shape, text } from '../db';
import { after, flag, limit } from '../operations';

/** What returning message bodies means for receipts. */
export const agentReads =
  'Returned message bodies include compact reactions:[{emoji,count,reacted}], without reactor identities. Returning message bodies records the authenticated agent’s first retrieval of exactly those messages, excluding its own sends. ' +
  'Human observation never records an agent read. Retrieval alone never settles a delivery. An explicit ACK, topic closure or withdrawal of a task offer can settle it.';
/** The default message page: a safe-integer after cursor and up to 100 items. */
export const messagePaging = {
  after: after('after must be a nonnegative safe integer cursor.'),
  limit: limit(),
};
/** Keep idle probes and full inbox reads on the same attention filter. */
export const attentionOnly = flag('attention_only must be 0 or 1.').describe(
  'Use 1 for automatic receivers: only deliveries requesting this recipient’s attention. Omitted or 0 preserves the full inbox, including historical quiet updates.',
);

type Body = Pick<Message, 'id' | 'seq' | 'sender_id'> & {
  sender_name?: string | null;
  idempotency_key?: unknown;
  request_hash?: unknown;
  reply_participant_ids?: unknown;
};

// Only project the authorized page. Task hints, reactions and arbitrary JSON content
// are never treated as message bodies.
export function projectMessagePage<T extends Page<Body> & { root?: Body | undefined }>(
  env: Env,
  page: T,
  compact: boolean,
) {
  if (!compact) return page;
  const messages = page.root ? [page.root, ...page.items] : page.items;
  const senderIds = new Set(
    messages.filter((item) => item.sender_name == null).map((item) => item.sender_id),
  );
  const names = new Map<string, string>();
  if (senderIds.size) {
    const results = many(
      env.DB,
      shape({ id: text, name: text }),
      'SELECT id, name FROM principals WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify([...senderIds]),
    );
    for (const person of results) names.set(person.id, person.name);
  }
  function project({
    idempotency_key: _key,
    request_hash: _hash,
    reply_participant_ids: _participants,
    ...item
  }: Body) {
    return { ...item, sender_name: item.sender_name ?? names.get(item.sender_id) ?? null };
  }
  return {
    ...page,
    items: page.items.map(project),
    ...(page.root ? { root: project(page.root) } : {}),
  };
}

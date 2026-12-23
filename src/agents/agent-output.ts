// Project only the authorized, byte-bounded message page. Task hints, reactions and
// arbitrary JSON in message content never enter this projection.
import type { Env, Message, Page } from '../types';
import { many, shape, text } from '../db';

type Body = Pick<Message, 'sender_id'> & {
  sender_name?: string | null;
  idempotency_key?: unknown;
  request_hash?: unknown;
  reply_participant_ids?: unknown;
};

export function agentRead<T extends Page<Body> & { root?: Body | undefined }>(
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

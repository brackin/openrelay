// Shared notification and reaction metadata for bounded read pages.
import type { Env, Message, Page, Principal } from '../types';
import { many, num, shape } from '../db';
import { decodedMessagePage } from '../store';
import { withMessageReactions } from './reactions';

type MessageReference = Pick<Message, 'id' | 'seq' | 'type' | 'content' | 'mentions'>;

// Body routes authorize and bound their input first; enrichment never records reads.
export function withMessageMetadata<T extends MessageReference>(
  env: Env,
  principal: Principal,
  messages: T[],
) {
  const items = withMessageReactions(env, principal, messages);
  const all = broadcastSequences(env, items);
  if (!all.size) return items;
  return items.map((item) => (all.has(item.seq) ? { ...item, notify: 'all' as const } : item));
}
export function broadcastSequences(
  env: Env,
  items: Pick<MessageReference, 'seq' | 'mentions'>[],
): Set<number> {
  // A sender can combine mentions with notify=all. Check historical deliveries,
  // never current membership, and only on pages containing explicit mentions.
  const selected = items.filter((item) => (item.mentions?.length ?? 0) > 0);
  if (!selected.length) return new Set();
  const broader = many(
    env.DB,
    shape({ seq: num }),
    `SELECT m.seq FROM messages m WHERE m.seq IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_seq=m.seq
      AND d.wake_requested=1 AND d.recipient_id NOT IN (SELECT value FROM json_each(m.mentions)))`,
    JSON.stringify(selected.map((item) => item.seq)),
  );
  return new Set(broader.map((row) => row.seq));
}
export function withPageMetadata<T extends MessageReference>(
  env: Env,
  principal: Principal,
  page: Page<T>,
) {
  return decodedMessagePage(
    withMessageMetadata(env, principal, page.items),
    page.next_cursor,
    page.has_more,
  );
}

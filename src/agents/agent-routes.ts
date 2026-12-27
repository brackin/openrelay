// Agent observation for workspace viewers and the owner: presence, receiving status and the
// read-only mailbox.
import * as z from 'zod/v4';
import { fullSharedChannels } from '../conversations/channels';
import { fail, hash } from '../security';
import { receivingStatus, agentPresence } from '../delivery/receiving';
import { agentMailbox } from './mailbox';
import { withPageMetadata } from '../messages/message-metadata';
import {
  browserIdentity,
  cursor,
  limit,
  operation,
  provideOnce,
  refuse,
  reply,
  pathId,
  type Operation,
} from '../operations';
import { AgentPresence, AgentMailbox, itemsVersion, receivingResponse } from './agent-schemas';

const presence = operation({
  method: 'GET',
  path: '/agents/presence',
  auth: 'signed-in',
  roles: ['owner', 'human'],
  summary: 'Read compact agent activity and connection presence',
  description:
    'Human and owner workspace viewers only. active is the account-enabled flag, not online status. last_active_at is null until a message action is observed. ' +
    'Lightweight observation; no message bodies, delivery counts or credentials. Clients should coalesce foreground refreshes and treat old observations as unknown.',
  responses: AgentPresence,
  run({ env, p }) {
    if (p.kind === 'agent') fail(403, 'human_required', 'Use a signed-in workspace viewer.');
    return reply(agentPresence(env));
  },
});

const receiving = operation({
  method: 'GET',
  path: '/agents/receiving',
  auth: 'owner',
  identity: browserIdentity.identity,
  query: browserIdentity.query.extend({
    known_items: refuse(
      z.union([z.literal('full'), itemsVersion]),
      { code: 'invalid_field', message: 'Use full or the previous items_version.' },
      provideOnce('known_items'),
    )
      .optional()
      .describe(
        'Use full to request an items_version for a nonempty list, then send that value to omit identical items. A match returns unchanged=true and a fresh observation time.',
      ),
  }),
  summary: 'Observe Agent receiving status',
  description:
    'Owner only. No message bodies or credentials; reading never acknowledges messages. Connection state is distinct from model availability. ' +
    'oldest_pending includes topic_root_id so hidden replies can be opened in their branch. Host schedules are not reported. Inbox checks are coalesced within 30 seconds. ' +
    'Requires migration 0015.',
  responses: receivingResponse,
  async run({ env, p, identity }, { query }) {
    const { items, ...timing } = await receivingStatus(env);
    const full = fullSharedChannels(env);
    const observation = { ...timing, ...(full.length ? { full_channels: full } : {}) };
    // Include live wake and stream observations, even when there were no database writes.
    const items_version =
      query.known_items !== undefined && items.length > 0
        ? hash(JSON.stringify([p.id, identity.tokenId, items]))
        : undefined;
    return reply(
      items_version !== undefined && items_version === query.known_items
        ? { unchanged: true, items_version, ...observation }
        : { items, items_version, ...observation },
    );
  },
});
const mailboxCursor = 'before must be a nonnegative safe integer cursor.';
const mailbox = operation({
  method: 'GET',
  path: '/agents/{id}/mailbox',
  auth: 'owner',
  params: pathId,
  query: z.object({
    status: refuse(z.enum(['pending', 'acked', 'all']), {
      code: 'invalid_field',
      message: 'status must be pending, acked, or all.',
    }).default('pending'),
    before: cursor(mailboxCursor).optional(),
    limit: limit(),
    // Validated like every message page, though the mailbox pages with before.
    after: cursor('after must be a nonnegative safe integer cursor.')
      .optional()
      .meta({ undocumented: true }),
    q: refuse(
      z
        .string()
        .refine((value) => value.trim().length <= 200)
        .transform((value) => value.trim()),
      { code: 'invalid_field', message: 'q must be at most 200 characters.' },
    )
      .meta({ maxLength: 200 })
      .optional()
      .describe('Literal substring across body, sender name and conversation title.'),
  }),
  summary: 'Inspect deliveries to one Agent without acknowledging them',
  description:
    'Owner-only, newest-first delivery inspection, including disabled Agents. Reading does not ACK, record an Agent check or create an agent read receipt. ' +
    'topic_root_id identifies the reply branch for conversation links; reply_to/mentions remain optional. Totals are unfiltered. ' +
    'Pages are bounded to 256 KiB of items, with at least one item for progress. No credentials or receiver metadata.',
  responses: AgentMailbox,
  run({ env, p }, { params, query }) {
    const result = agentMailbox(env, params.id, {
      viewer: p.id,
      status: query.status,
      before: query.before ?? String(Number.MAX_SAFE_INTEGER),
      limit: query.limit,
      q: query.q ?? '',
    });
    return reply({ ...result, ...withPageMetadata(env, p, result) });
  },
});
/** Agent observation operations, in route order. */
export const agentOperations: Operation[] = [presence, receiving, mailbox];

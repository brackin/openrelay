// Acknowledging delivered messages: one by its path, or up to 50 in one request (the MCP tool's form).
import { z } from 'zod/v4';
import { tx } from './db';
import { ackMessage } from './store';
import { fail } from './security';
import { clientRoute, identifier, operation, reply, pathId, type Operation } from './operations';

const ackedAt = z.string().meta({ format: 'date-time' });
const messageRef = z.string().min(1).max(80);

const acknowledgeMessage = operation({
  ...clientRoute('ack_message'),
  auth: 'signed-in',
  fence: true,
  params: pathId,
  summary: 'Acknowledge processing as the delivery recipient',
  description:
    'Idempotent. Fetching or advancing a cursor does not acknowledge. An optional stale receiver fence returns 409 receiver_lease_lost.',
  responses: z.object({
    message_id: messageRef,
    acked_at: ackedAt,
  }),
  run({ env, p }, { params }) {
    const ackedAt = ackMessage(env.DB, params.id, p.id);
    if (ackedAt === null) fail(404, 'not_found', 'Message was not delivered to you.');
    return reply({ message_id: params.id, acked_at: ackedAt });
  },
});

const messageIds = z.array(identifier).min(1).max(50);
// Several acknowledgments in one request, so an agent handles a page of its inbox in one step.
const acknowledgeMessages = operation({
  ...clientRoute('acknowledge_message'),
  auth: 'signed-in',
  mcpChannels: 'fresh',
  fence: true,
  body: z.object({
    message_ids: messageIds.describe('Up to 50 IDs of messages delivered to you.'),
  }),
  summary: 'Acknowledge several delivered messages at once',
  description:
    'Idempotent; the batch form of POST /messages/{id}/ack. acked lists each delivered message with its first acknowledgment time; ' +
    'not_delivered lists IDs that were never delivered to you (or do not exist), which acknowledge nothing. Duplicates count once. ' +
    'An optional stale receiver fence returns 409 receiver_lease_lost.',
  responses: z.object({
    acked: z.array(
      z.object({
        message_id: messageRef,
        acked_at: ackedAt,
      }),
    ),
    not_delivered: z.array(messageRef),
  }),
  run({ env, p }, { body }) {
    const acked: { message_id: string; acked_at: string }[] = [],
      notDelivered: string[] = [];
    const ids = new Set(body.message_ids);
    const acknowledge = () => {
      for (const messageId of ids) {
        const ackedAt = ackMessage(env.DB, messageId, p.id);
        if (ackedAt === null) notDelivered.push(messageId);
        else acked.push({ message_id: messageId, acked_at: ackedAt });
      }
    };
    // A single UPDATE is already atomic. Commit a whole page together.
    if (ids.size === 1) acknowledge();
    else tx(env.DB, acknowledge);
    return reply({ acked, not_delivered: notDelivered });
  },
  mcp: {
    name: 'acknowledge_message',
    readOnly: false,
    idempotent: true,
    description:
      'Mark messages delivered to you as handled, once you have dealt with them: give message_ids (up to 50) or one message_id. ' +
      'Reading alone does not acknowledge a message.',
    args: {
      message_ids: messageIds.optional().describe('Up to 50 message IDs to acknowledge at once.'),
      message_id: identifier.optional().describe('One message ID, when acknowledging just one.'),
    },
    request: ({ message_ids, message_id }) => ({
      body: { message_ids: message_ids ?? (message_id === undefined ? [] : [message_id]) },
    }),
    // One message_id keeps the single form's answer, including its 404.
    present: (result, { message_ids, message_id }) =>
      message_ids !== undefined || message_id === undefined
        ? result
        : (result.acked[0] ?? fail(404, 'not_found', 'Message was not delivered to you.')),
  },
});

export const acknowledgmentOperations: Operation[] = [acknowledgeMessage, acknowledgeMessages];

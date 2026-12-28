// Acknowledging delivered messages: one by its path, or up to 50 in one request (the MCP tool's form).
import * as z from 'zod/v4';
import { guardDelivery } from '../delivery/turns';
import { ackMessage } from '../store';
import { fail } from '../security';
import {
  receiverWrite,
  identifier,
  turnHeader,
  ifMatch,
  operation,
  reply,
  pathId,
  type Operation,
} from '../operations';
import { date, id } from '../api-schemas';

const acknowledgment = z.object({ message_id: id, acked_at: date });

const acknowledgeMessage = operation({
  client: 'ack_message',
  auth: 'signed-in',
  fence: true,
  headers: {
    ...turnHeader,
    ...ifMatch('message revision for each pending input, or 0 if unedited'),
  },
  params: pathId,
  summary: 'Acknowledge processing as the delivery recipient',
  description:
    'Idempotent. Fetching or advancing a cursor does not acknowledge. An optional stale receiver fence returns 409 receiver_lease_lost.',
  responses: acknowledgment,
  run(c, { params }) {
    const { env, p } = c;
    const ackedAt = receiverWrite(c, () => {
      guardDelivery(c, params.id);
      return ackMessage(env.DB, params.id, p.id);
    });
    if (ackedAt === null) fail(404, 'not_found', 'Message was not delivered to you.');
    env.RECEIVER_WAIT?.notify(p.id);
    return reply({ message_id: params.id, acked_at: ackedAt });
  },
});

const messageIds = z.array(identifier).min(1).max(50);
// Several acknowledgments in one request, so an agent handles a page of its inbox in one step.
const acknowledgeMessages = operation({
  client: 'acknowledge_message',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  fence: true,
  headers: {
    ...turnHeader,
    ...ifMatch('message revision for each pending input, or 0 if unedited'),
  },
  body: z.object({
    message_ids: messageIds.describe('Up to 50 IDs of messages delivered to you.'),
  }),
  summary: 'Acknowledge several delivered messages at once',
  description:
    'Idempotent; the batch form of POST /messages/{id}/ack. acked lists each delivered message with its first acknowledgment time; ' +
    'not_delivered lists IDs that were never delivered to you (or do not exist), which acknowledge nothing. Duplicates count once. ' +
    'An optional stale receiver fence returns 409 receiver_lease_lost.',
  responses: z.object({
    acked: z.array(acknowledgment),
    not_delivered: z.array(id),
  }),
  run(c, { body }) {
    const { env, p } = c;
    const acked: z.infer<typeof acknowledgment>[] = [],
      notDelivered: string[] = [];
    const ids = new Set(body.message_ids);
    const acknowledge = () => {
      for (const messageId of ids) {
        guardDelivery(c, messageId);
        const ackedAt = ackMessage(env.DB, messageId, p.id);
        if (ackedAt === null) notDelivered.push(messageId);
        else acked.push({ message_id: messageId, acked_at: ackedAt });
      }
    };
    receiverWrite(c, acknowledge);
    if (acked.length) env.RECEIVER_WAIT?.notify(p.id);
    return reply({ acked, not_delivered: notDelivered });
  },
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'Mark messages delivered to you as handled, once you have dealt with them: give message_ids (up to 50) or one message_id. ' +
      'Reading alone does not acknowledge a message.',
    args: {
      attempt: z.uuid().optional(),
      expected_revision: z
        .int()
        .nonnegative()
        .optional()
        .describe('Current revision for manual reconciliation after reviewing an edited delivery.'),
      message_ids: messageIds.optional().describe('Up to 50 message IDs to acknowledge at once.'),
      message_id: identifier.optional().describe('One message ID, when acknowledging just one.'),
    },
    request: ({ message_ids, message_id, attempt, expected_revision }) => ({
      ...(expected_revision !== undefined ? { expected: expected_revision } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      body: {
        message_ids: [...(message_ids ?? []), ...(message_id === undefined ? [] : [message_id])],
      },
    }),
    // One message_id keeps the single form's answer, including its 404.
    present: (result, { message_ids, message_id }) =>
      message_ids !== undefined || message_id === undefined
        ? result
        : (result.acked[0] ?? fail(404, 'not_found', 'Message was not delivered to you.')),
  },
});

export const acknowledgmentOperations: Operation[] = [acknowledgeMessage, acknowledgeMessages];

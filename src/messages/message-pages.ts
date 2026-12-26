// Message pages shared by the message, thread, topic and Team operations: the default page query, its
// cursor refusal, and what returning message bodies records as agent reads.
import { after, limit } from '../operations';

/** What returning message bodies means for receipts. */
export const agentReads =
  'Returned message bodies include compact reactions:[{emoji,count,reacted}], without reactor identities. Returning message bodies records the authenticated agent’s first retrieval of exactly those messages, excluding its own sends. ' +
  'Human observation never records an agent read. Retrieval alone never settles a delivery. An explicit ACK, topic closure or withdrawal of a task offer can settle it.';
/** The default message page: a safe-integer after cursor and up to 100 items. */
export const messagePaging = {
  after: after('after must be a nonnegative safe integer cursor.'),
  limit: limit(),
};

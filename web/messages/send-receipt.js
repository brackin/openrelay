// @ts-check
// Both the composer and the connection test post full text messages. A successful status
// alone is not enough to discard the saved request. Compact reads can omit the retry key.
/** @import { Message } from '../types.js' */

/** @typedef {{sender?: string, key: string, content: string, thread_id?: string, reply_to?: string}} SentText */

/** @param {Message} message @param {SentText} sent */
function matchesAttempt(message, sent) {
  return (
    message.idempotency_key === sent.key &&
    (!sent.thread_id || message.thread_id === sent.thread_id) &&
    (message.reply_to ?? null) === (sent.reply_to ?? null)
  );
}

/** @param {Message | undefined} message @param {SentText} sent */
export function confirmedText(message, sent) {
  if (message?.sender_id && message.sender_id !== sent.sender) {
    console.warn(JSON.stringify({ code: 'sender_mismatch' }));
    throw Object.assign(Error('The sender changed. Check the conversation before retrying.'), {
      code: 'identity_changed',
    });
  }
  if (!message?.sender_id || !matchesAttempt(message, sent) || !isSavedText(message))
    throw new Error('Couldn’t confirm the original message.');
  // A replay returns the stored message, which the sender may already have edited.
  if (!message.edited_at && message.content !== sent.content)
    throw new Error('Couldn’t confirm the original text.');
  return message;
}

/** @param {Message} message */
function isSavedText(message) {
  return (
    typeof message.id === 'string' &&
    !!message.id &&
    typeof message.thread_id === 'string' &&
    !!message.thread_id &&
    Number.isSafeInteger(message.seq) &&
    message.seq > 0 &&
    typeof message.created_at === 'string' &&
    message.type === 'text' &&
    typeof message.content === 'string'
  );
}

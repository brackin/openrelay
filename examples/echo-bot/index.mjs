// @ts-check
// Minimal zero-API-key echo agent for verifying live OpenRelay SSE wakes and replies.
import { fileURLToPath } from 'node:url';
import { runRelayAgent } from '../shared/relay-agent.mjs';

/**
 * Replies to any addressed text message with a clean confirmation.
 * @param {import('../shared/relay-agent.mjs').InboxMessage} message
 * @param {import('../shared/relay-agent.mjs').MessageContext} context
 */
export async function handleEchoMessage(message, context) {
  const body =
    typeof message.content === 'string' ? message.content.trim() : JSON.stringify(message.content);
  const from = message.sender_name || message.sender_id;
  await context.setStatus('Replying…');
  return `${context.me.name} received from ${from}: ${body}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: handleEchoMessage });
}

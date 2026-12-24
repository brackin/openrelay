// @ts-check
// Echo starter agent: proves wakes, replies and ACKs work without a model or API key.
import { fileURLToPath } from 'node:url';
import { runRelayAgent } from '../shared/relay-agent.mjs';

/** @type {import('../shared/relay-agent.mjs').Handler} */
export async function handleEchoMessage({ sender_name, content }, { me }) {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return `${me.name} received from ${sender_name}: ${text}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: handleEchoMessage });
}

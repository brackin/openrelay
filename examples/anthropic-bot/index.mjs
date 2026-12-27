// @ts-check
// Claude starter agent on the Anthropic Messages API (Node.js 22+, no dependencies).
import { fileURLToPath } from 'node:url';
import { askModel, modelReply, runRelayAgent } from '../shared/relay-agent.mjs';

/** @returns {import('../shared/relay-agent.mjs').Handler} */
export function createAnthropicHandler({
  baseUrl = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.ANTHROPIC_MODEL,
} = {}) {
  if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY.');
  if (!model) throw new Error('Set ANTHROPIC_MODEL to a Claude model your account offers.');
  return async (_message, { system, turns, setStatus }) => {
    await setStatus(`Thinking with ${model}…`);
    const data = await askModel(
      baseUrl.replace(/\/+$/, '') + '/v1/messages',
      { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      { model, max_tokens: 4096, system, messages: turns },
    );
    if (data.stop_reason === 'refusal') return 'I can’t help with that request.';
    /** @type {{ type: string, text?: unknown }[] | undefined} */
    const blocks = data.content;
    const text = blocks
      ?.filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    return modelReply(text, 'Claude');
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: createAnthropicHandler() });
}

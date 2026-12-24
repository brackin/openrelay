// @ts-check
// Claude starter agent on the Anthropic Messages API (Node.js 22+, no dependencies).
import { fileURLToPath } from 'node:url';
import { askModel, runRelayAgent } from '../shared/relay-agent.mjs';

/** @returns {import('../shared/relay-agent.mjs').Handler} */
export function createAnthropicHandler({
  baseUrl = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5',
} = {}) {
  if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY.');
  return async (_message, { system, turns, setStatus }) => {
    await setStatus(`Thinking with ${model}…`);
    const data = await askModel(
      baseUrl.replace(/\/+$/, '') + '/v1/messages',
      { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      // max_tokens covers thinking as well as the reply. Low effort suits chat.
      { model, max_tokens: 16000, output_config: { effort: 'low' }, system, messages: turns },
    );
    if (data.stop_reason === 'refusal') return 'I can’t help with that request.';
    const text = data.content
      ?.filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    if (!text) throw new Error('Claude returned no text');
    return text;
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: createAnthropicHandler() });
}

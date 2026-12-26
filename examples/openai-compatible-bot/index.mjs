// @ts-check
// Starter agent for any /chat/completions API: OpenAI, xAI, Ollama, OpenRouter or Gemini
// (Node.js 22+, no dependencies).
import { fileURLToPath } from 'node:url';
import { NoAnswer, askModel, runRelayAgent } from '../shared/relay-agent.mjs';

/** @returns {import('../shared/relay-agent.mjs').Handler} */
export function createOpenAiHandler({
  baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.OPENAI_MODEL,
} = {}) {
  if (!model) throw new Error('Set OPENAI_MODEL to a model your provider offers.');
  return async (_message, { system, turns, setStatus }) => {
    await setStatus(`Thinking with ${model}…`);
    const data = await askModel(
      baseUrl.replace(/\/+$/, '') + '/chat/completions',
      apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
      { model, messages: [{ role: 'system', content: system }, ...turns] },
    );
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new NoAnswer('The model returned no text');
    return text;
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: createOpenAiHandler() });
}

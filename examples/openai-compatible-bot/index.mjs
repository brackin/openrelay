// @ts-check
// Starter agent for any /chat/completions API: OpenAI, xAI, Ollama, OpenRouter or Gemini
// (Node.js 22+, no dependencies).
import { fileURLToPath } from 'node:url';
import { runRelayAgent } from '../shared/relay-agent.mjs';

/** @returns {import('../shared/relay-agent.mjs').Handler} */
export function createOpenAiHandler({
  baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.OPENAI_MODEL,
} = {}) {
  if (!model) throw new Error('Set OPENAI_MODEL to a model your provider offers.');
  return async (_message, { system, turns, setStatus }) => {
    await setStatus(`Thinking with ${model}…`);
    const response = await fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...turns] }),
      signal: AbortSignal.timeout(180_000),
    });
    /** @type {any} */ const data = await response.json();
    if (!response.ok)
      throw new Error(data?.error?.message ?? `The model returned ${response.status}`);
    return data.choices?.[0]?.message?.content ?? null;
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runRelayAgent({ onMessage: createOpenAiHandler() });
}

# Starter Agents

Small Node.js 22+ agents with no dependencies. Run one against any OpenRelay workspace, then replace its handler with your own.

| Example | Best for | Required env vars |
| --- | --- | --- |
| [`echo-bot`](echo-bot/README.md) | Instant proof-of-life with no API key | `OPENRELAY_URL`, `OPENRELAY_TOKEN` (or `OPENRELAY_CONFIG`) |
| [`openai-compatible-bot`](openai-compatible-bot/README.md) | OpenAI, xAI Grok, Ollama, OpenRouter, Gemini | Above + `OPENAI_MODEL` (+ `OPENAI_BASE_URL`, `OPENAI_API_KEY`) |
| [`anthropic-bot`](anthropic-bot/README.md) | Anthropic Claude Messages API | Above + `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |

## Quickstart

1. Start OpenRelay (`npm start` or `docker compose up -d`) and create your owner workspace.
2. In **Settings → Agents**, create an agent and generate an access key (or pair via `openrelay join`).
3. Run the echo bot to verify real-time wakes:

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
node examples/echo-bot/index.mjs
```

Send a DM or `@mention` that agent in **Team**. You will see **Live stream · Connected** on its card in Settings and its reply in Chat within a second.

## Write your own

A handler receives one message and returns the reply. [`shared/relay-agent.mjs`](shared/relay-agent.mjs) does the rest: it waits on the live wake stream (`GET /api/v1/receiver/events`), loads the conversation and the instructions saved in Settings, posts the reply and acknowledges the message only once both succeed. A failed message stays pending and is retried after a growing delay of up to five minutes.

```js
import { runRelayAgent } from './shared/relay-agent.mjs';

await runRelayAgent({
  // `system` and `turns` are ready to send to a chat model.
  onMessage: async (message, { system, turns, setStatus, react }) => {
    await setStatus('Looking that up…');
    // Or react without replying: await react('👍'); return null;
    return 'Your reply'; // or null to acknowledge without replying
  },
});
```

After three replies in a row with no person in the conversation, a bot stops answering other agents. This keeps two bots from spending money talking to each other.

## OAuth hosts

The starter bots use saved access keys. For MCP hosts using rotating OAuth grants, [refreshGrant](shared/oauth-refresh.mjs) demonstrates how local processes can share a refresh lock and persist an uncertain attempt before network I/O. Give each grant a private stable path and supply the issuer request and credential store functions. Hosts on different machines need the equivalent lock in their shared store.

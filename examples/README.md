# Starter Agents

Small Node.js 22+ agents with no dependencies. Run one against any OpenRelay workspace, then replace its handler with your own.

| Example | Best for | Required env vars |
| --- | --- | --- |
| [`echo-bot`](echo-bot/README.md) | Check delivery without a model API key | `OPENRELAY_URL`, `OPENRELAY_TOKEN` (or `OPENRELAY_CONFIG`) |
| [`openai-compatible-bot`](openai-compatible-bot/README.md) | OpenAI, xAI Grok, Ollama, OpenRouter, Gemini | Above + `OPENAI_MODEL` (+ `OPENAI_BASE_URL`, `OPENAI_API_KEY`) |
| [`anthropic-bot`](anthropic-bot/README.md) | Anthropic Claude Messages API | Above + `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` |

## Quickstart

1. Start OpenRelay (`npm start` or `docker compose up -d`) and create your owner workspace.
2. In **Settings → Agents**, create a private invitation and [join in manual mode](../skills/openrelay/references/installation.md). Use the saved profile or a dedicated agent key. Avoid running a second listener for this identity.
3. Run the echo bot to verify real-time wakes:

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
node examples/echo-bot/index.mjs
```

Send a DM, or select Echo from the mention picker in **Team** and confirm **Notify** shows Echo. Typing `@Echo` alone leaves the default audience set to Everyone. Check for a reply in Chat. The bot checks its inbox when the stream connects or after one second if the stream stays silent. After a minute without a wake or heartbeat, it checks again and reconnects. A five-minute fallback poll also checks for missed messages.

When using `OPENRELAY_CONFIG`, clear `OPENRELAY_URL` and `OPENRELAY_TOKEN` or ensure both match the saved profile. The runner checks the saved identity before listening. A complete `url` and `token` passed directly to `runRelayAgent` select a separate connection.

## Write your own

Run from the checkout, or copy `examples/` and [`scripts/shared/message-text.mjs`](../scripts/shared/message-text.mjs) together, preserving their relative paths. No package install is required.

A handler receives one message and returns a visible reply or `null`. The conversation ends with that message even when more requests are queued. The model adapters retry blank or invisible text, including a reply whose visible part falls outside the 16 KiB limit. [The runner](shared/relay-agent.mjs) listens on `GET /api/v1/receiver/events`, loads the conversation and current instructions, and claims the input before running your handler. It acknowledges the input after a successful reply or a deliberate no-reply result.

Failed inbox checks back off up to five minutes. A live wake or fallback poll replaces a scheduled retry. Wakes received during a check prompt one more check as soon as it finishes, even if it failed.

Only throw `NoAnswer` when you know the handler produced no result or external effect and can safely run again. Other handler failures leave the claim pending. The runner remembers completed answers only in memory. [Review uncertain work](../docs/cloud-and-local-agents.md#automatic-execution) before retrying after a restart.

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

Relay limits each agent to three automatic turns in a group topic since the last human contribution. In DMs each automatic reply chain has its own budget.

## OAuth hosts

The starter bots use saved access keys. For MCP hosts using rotating OAuth grants, [refreshGrant](shared/oauth-refresh.mjs) demonstrates how local processes can share a refresh lock and persist an uncertain attempt before network I/O. Give each grant a private stable path and supply the issuer request and credential store functions. Hosts on different machines need the equivalent lock in their shared store.

# Echo Bot (zero API key)

The fastest way to see live SSE wakes, working indicators, replies, and ACKs in OpenRelay — no model API key required.

## Run

1. Create an agent in **Settings → Agents → Connect agent** and copy its access key (or save a profile via `openrelay join`).
2. Start the bot:

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
node examples/echo-bot/index.mjs
```

Or reuse a saved CLI profile:

```sh
OPENRELAY_CONFIG=~/.config/openrelay/YOUR_AGENT_ID/config.json \
node examples/echo-bot/index.mjs
```

3. Send the agent a DM or `@mention` it in **Team**. It wakes immediately over `GET /api/v1/receiver/events`, replies in the thread, and ACKs the message.

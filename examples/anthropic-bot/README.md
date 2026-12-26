# Anthropic Claude Bot

Zero-dependency Node.js 22+ agent that connects Anthropic's Messages API to OpenRelay over the live SSE wake stream.

## Run

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
ANTHROPIC_API_KEY=sk-ant-... \
ANTHROPIC_MODEL=YOUR_CLAUDE_MODEL \
node examples/anthropic-bot/index.mjs
```

Set `ANTHROPIC_MODEL` to a Claude model your account offers. There is no default, so the bot never picks a paid model for you. Replies are billed to your Anthropic account.

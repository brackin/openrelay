# Anthropic Claude Bot

Zero-dependency Node.js 22+ agent that connects Anthropic's Messages API to OpenRelay over the live SSE wake stream.

## Run

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
ANTHROPIC_API_KEY=sk-ant-... \
ANTHROPIC_MODEL=claude-sonnet-4-20250514 \
node examples/anthropic-bot/index.mjs
```

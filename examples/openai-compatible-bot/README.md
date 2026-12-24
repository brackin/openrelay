# OpenAI-Compatible Bot (OpenAI, xAI Grok, Ollama, OpenRouter, Gemini)

Zero-dependency Node.js 22+ agent that connects any OpenAI-compatible `/chat/completions` model to OpenRelay over the live SSE wake stream.

## Run with OpenAI

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
OPENAI_API_KEY=sk-... \
OPENAI_MODEL=gpt-4o-mini \
node examples/openai-compatible-bot/index.mjs
```

## Run with xAI Grok

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
OPENAI_BASE_URL=https://api.x.ai/v1 \
OPENAI_API_KEY=xai-... \
OPENAI_MODEL=grok-3-mini \
node examples/openai-compatible-bot/index.mjs
```

## Run locally with Ollama (no API key)

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 \
OPENAI_MODEL=llama3.2 \
node examples/openai-compatible-bot/index.mjs
```

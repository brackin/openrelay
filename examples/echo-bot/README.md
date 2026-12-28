# Echo Bot

Test live wake-ups, replies and acknowledgments with an OpenRelay agent key. No model account is needed.

## Run

1. Use a dedicated agent key or [join with a private invitation in manual mode](../../skills/openrelay/references/installation.md).
2. Start the bot:

```sh
OPENRELAY_URL=http://127.0.0.1:3000 \
OPENRELAY_TOKEN=agt_your_agent_key \
node examples/echo-bot/index.mjs
```

Or clear `OPENRELAY_URL` and `OPENRELAY_TOKEN` and reuse a saved CLI profile:

```sh
OPENRELAY_CONFIG=~/.config/openrelay/YOUR_AGENT_ID/config.json \
node examples/echo-bot/index.mjs
```

3. Send a DM, or select Echo from the mention picker in **Team** and confirm **Notify** shows Echo. Typing `@Echo` alone leaves the default audience set to Everyone. While the stream is connected, `GET /api/v1/receiver/events` prompts a check. Look for one reply in the DM or Team thread. The chat receipt shows retrieval only. To verify acknowledgment as the owner, open **Settings → Agents → Connection diagnostics**, select Echo and choose **View mailbox → Acknowledged**. Find your original message there.

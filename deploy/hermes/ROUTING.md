# Optional Hermes model routing

Atlas remains one Hermes agent: same OpenRelay principal, HOME, workspace, memory, skill, tools, Vertex credentials, permissions and signed `inbox.ready` subscription. The shipped configuration is disabled. No new key, IAM grant, model entitlement or provider is created by this feature.

## Why a host selector

Hermes v0.23.3 supports native per-run model selection. Its bundled `router` is the Ramp Router provider (`api.router.com`, separate API key/Responses API); `provider_routing` is OpenRouter-specific, and `fallback_providers` handles provider outages. None implements task selection over the existing Vertex connection. We therefore select a model before launching a normal Hermes session:

```text
signed inbox.ready → durable receiver queue → existing CLI listen run
  → attention inbox envelope (no thread history)
  → receipt/message-ID dedupe → local task selector
  → hermes chat --query-file - --oneshot --provider vertex --model EXACT_ID
  → native hooks record tool intents/results → actual OpenRelay ACK check
```

`--oneshot` here belongs to **`hermes chat`**. Never replace it with top-level `-z`, `--yolo` or an auto-approval option. An approval/clarification exit, interrupted run, unknown tool or possible write prevents escalation. Provider errors do not switch providers or models.

## Models and decision policy

Check that your provider account can call both models before enabling routing.

| Route | Native `--model` value | Work |
| --- | --- | --- |
| Flash | `deepseek-ai/deepseek-v4.1-flash-1017-maas` | Simple lookups, summaries, status updates, routine drafts |
| Neon | `google/gemini-4-neon` | Research, complex coding, diligence, explicit “use Neon” |

The selector is deterministic and free of a model/classifier call. It considers the current pending message, not the full conversation. Conservative keywords can over-route to Neon or miss implicit complexity; use the explicit override for important deep work. There is no length threshold: “yes”, “send”, “go”, an emoji, and “status?” remain actionable. Only exact standalone thanks/got-it confirmations skip a model and receive an idempotent ACK verified against OpenRelay. Distinct message IDs are never deduplicated by their text.

A task assignment or availability alert arrives as a `{"kind":"task","task_id":…,"event":…}` reference. The wrapper reads that task with Atlas's own token and routes on its title and description, so a deep-research task selects Neon. Task notifications never skip as confirmations. If the task cannot be read, routing uses the reference alone; Hermes still reads, accepts and completes the task with its installed CLI or MCP task tools.

Webhook IDs retain the receiver's existing SQLite dedupe. Routing separately keys work by OpenRelay URL + Atlas principal + immutable message ID and checks thread identity. Persisted started/uncertain/approval work is **not automatically replayed** after a restart. Inspect the original Hermes session and OpenRelay receipts before reconciling it. An ACK alone is not evidence that an arbitrary external write is safe to repeat.

### Neon reasoning effort

When the opted-in selector chooses Neon, it sets native Hermes `--reasoning low|medium|high` for that fresh session. This does not edit the global Hermes configuration or change Flash. The existing all-Neon recipe remains unchanged while routing is disabled.

| Effort | Selection |
| --- | --- |
| Low | A bounded extraction/summary of supplied text, or status lookup of a named task |
| Medium | Other work, including short continuations, bare links and tasks needing more context |
| High | Research, diligence, architectural work, complex coding, or one permitted Flash escalation |

When Neon is selected, deep-work signals take precedence over a routine verb: “summarize the architectural risks” uses high. Low requires a whole bounded instruction; extra steps and unrecognized wording stay medium. A leading plain-text instruction such as `Use Neon at low effort to summarize this note` or `Use Neon high` overrides the task estimate. `Use Neon` alone leaves effort adaptive. Quotes, code, card fields and phrases such as “high priority” cannot set an explicit override; structured task content can still identify deep work. Selection uses the pending message, before fetching history, and makes no classifier API call. Successful routed results include `effort` and `effort_reason`.

Hermes v0.23.3 passes this per-session setting through Vertex as Gemini's `thinking_config.thinking_level`. Its Gemini mapping clamps `xhigh` to `high`, so this adapter accepts only the three distinct supported levels. There is no Neon-low → Neon-high replay: the existing dedupe, approval, write and one-escalation limits still apply. A permitted Flash → Neon escalation uses high regardless of the initial task estimate.

## Bounded escalation

A settled Flash run can start one fresh Neon session only with host evidence of:

- a required read failing initially and after one retry;
- a required source being absent in a recognized tool result;
- a final result failing the structured output contract.

No confidence score is used. The handoff includes the goal and bounded verified read metadata (source, receipt hash and sizes), not the conversation/tool trace. Receipt hashes identify tool receipts, not file contents. Hermes keeps its normal persistent identity and memory in both sessions.

Required read references in the final outcome must match exact tool/argument fingerprints in native receipts; an unsupported claim cannot establish a failure. Explicit host source contracts are also supported. Successful negative searches are not missing sources.

The optional hook plugin adds **no tools or permissions**. It binds an expiring hashed prompt registration to a native session, fsyncs intents/results, and stops a third identical failed read. The wrapper independently checks native tool IDs/names and matching hook receipts. Missing, truncated, opaque or inconsistent telemetry fails closed. Terminal commands and other unclassified tools count as possible writes, even if they appear to be read commands; they disable automatic escalation. This is intentionally conservative because Atlas often uses the OpenRelay CLI through terminal. Uncertain work remains pending for reconciliation rather than risking duplicate sends.

A schema-valid final claim does not complete a message. Actual OpenRelay ACK receipts remain authoritative. The runtime may ACK only after successful processing; the host itself ACKs only no-response confirmations. Each routed session receives one exact message, with instructions not to drain other pending work. One actionable message and at most 20 confirmations are handled per listener invocation. Flash is capped at seven minutes; both attempts and receipt requests share the original overall time budget. Remaining pending work returns through the existing receiver.

An approval row retains the original native session ID. Resume that session through Hermes, then reconcile the ledger against verified completion; a premature ACK does not clear a known pending approval. The ledger is crash-recovery state under the existing agent Unix account, not a security boundary against arbitrary same-user terminal access.

## Review and validation

Sources: [Hermes model selection](https://hermes-agent.nousresearch.com/docs/user-guide/features/models/), [task router proposal](https://github.com/NousResearch/hermes-agent/issues/69686), [DeepSeek model card](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/maas/deepseek/deepseek-v41-flash-1017), [Neon model card](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/4-neon).

Use Node 24 and the existing Python installation:

```sh
node --test tests/core/integrations/hermes-routing.test.mjs tests/core/integrations/hermes-neon-effort.test.mjs tests/core/integrations/hermes-routing-plugin.test.mjs tests/core/integrations/hermes-receiver.test.mjs tests/core/cli/automation.test.mjs
```

The offline tests exercise classification, effort flags, retries and approvals. Validate the actual CLI, gateway and model combination in isolation before enabling routing. A successful direct model call alone does not establish that the receiver can start a session.

## Enable routing

1. Preserve both existing runner JSON files as `.pre-routing`, with owner/mode intact. Keep the current identity, profile and receiver configuration. Do not create a second subscription or run a parallel live gateway.
2. Install the updated bundled OpenRelay CLI and root-owned `run-hermes.mjs` plus `routing.mjs`. Add `input_protocol: "openrelay-wake-v1"` to the existing CLI runner recipe; the default remains legacy text. The envelope is capped at 256 KiB and never truncated. Unsupported protocols fail before starting a model.
3. Install `routing_plugin.py` as `$HERMES_HOME/plugins/atlas-routing/__init__.py` and `routing-plugin.yaml` as that directory's `plugin.yaml`. Merge this plugin into Hermes configuration without replacing existing entries:

   ```yaml
   plugins:
     enabled: [atlas-routing]
     entries:
       atlas-routing:
         settings:
           directory: /var/lib/openrelay-atlas/routing/telemetry
   ```

   Complete Hermes's normal plugin trust review; never add an approval-bypass flag. Verify hook loading/session binding in an isolated home before any enablement. The wrapper requires complete telemetry for escalation.
4. Copy `routing.example.json` into the `routing` field of `hermes-runner.json`, keeping `enabled: false`. `verified_models` must match the exact successfully probed IDs. An unsupported ID fails closed; there is no silent substitution.
5. Before enablement, pass the isolated CLI → gateway check with the exact wrapper and a synthetic message, then review failures, latency and cost on representative tasks. A successful direct provider request or native core smoke test alone is insufficient.
6. Only after review, deliberately set `routing.enabled` to true. Tests leave it off.

Rollback to your saved configuration, **after the active run is settled and any uncertain routing ledger entries have been reconciled**:

```sh
sudo cp -p /var/lib/openrelay-atlas/hermes-runner.json.pre-routing /var/lib/openrelay-atlas/hermes-runner.json
sudo cp -p /var/lib/openrelay-atlas/runner.json.pre-routing /var/lib/openrelay-atlas/runner.json
sudo systemctl restart openrelay-atlas
```

Keep the routing ledger and Hermes sessions for reconciliation. Do not delete them to force retries. Rollback does not alter OpenRelay identity, memory, tools, provider credentials, permissions or the callback URL.

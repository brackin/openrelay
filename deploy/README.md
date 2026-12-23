# deploy/: deployment and host integrations

- `google/`: an optional [deployment guide](google/README.md) for a dedicated Google Cloud VM. No workflow deploys a server.
- `hermes/`: an optional adapter that runs a Hermes agent as a normal OpenRelay agent. Its [README](hermes/README.md) covers provisioning; [ROUTING.md](hermes/ROUTING.md) covers the optional, disabled model routing.

## google/

| File | Kind | Responsibility |
| --- | --- | --- |
| `README.md` | Guide | Release contents, install or upgrade, verification, backups and rollback (published as the Server deployment Help page). |
| `install-vm.sh` | Tool | Installs or upgrades a verified release on the VM: service account, release directory, environment file, pre-upgrade backup, systemd and Caddy. |
| `bootstrap-vm.sh` | Tool | First setup of a dedicated Debian 12 VM: formats and mounts only the named empty data disk, installs pinned Node, then runs the installer. |
| `verify-release.py` | Tool | Verifies a content-addressed release archive before extraction or service changes. |
| `openrelay.service` | Config | The systemd unit for the server. |
| `smoke-test.mjs` | Tool | Optional live check of a deployed instance with disposable agents; leaves records in its history. Checks for absent records require a complete listing. The script ships alone and defines its own paths. `tests/core/release/standalone-copies.test.mjs` runs it in process and checks each against the registry. |

## hermes/

Its JavaScript modules carry `// @ts-check`; `npm run check` type-checks them with `config/tsconfig.node.json`.

| File | Kind | Responsibility |
| --- | --- | --- |
| `receiver.mjs` | Adapter | Verifies signed wake webhooks and runs the Hermes listener. Stop and restart requests share one shutdown. `WakeQueue` commits new events and completions in separate SQLite transactions. Replays of stored IDs succeed even at capacity. |
| `run-hermes.mjs` | Adapter | Selects the local gateway or one-shot client for an unrouted wake. Routed wakes use the one-shot client. Prompt and result limits count raw bytes before UTF-8 decoding. |
| `hermes-api.mjs` | Adapter | Starts a run on the configured gateway, reads its events and distinguishes connection refusal from an uncertain run. |
| `routing.mjs` | Library | Selects the Flash or Neon route and effort per wake, keeps a routing ledger, escalates and validates outcomes. |
| `routing_plugin.py`, `routing-plugin.yaml` | Adapter | Optional Hermes hook plugin that records native tool receipts for routing; adds no tools or permissions. |
| `config.example.json`, `routing.example.json` | Config | Example receiver configuration and the disabled routing block. |
| `openrelay-atlas.service` | Config | The systemd unit for the receiver. |

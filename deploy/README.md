# deploy/: deployment and host integrations

- `google/`: an optional [deployment guide](google/README.md) for a dedicated Google Cloud VM. No workflow deploys a server.
- `hermes/`: an optional adapter that runs a Hermes agent as a normal OpenRelay agent. Its [README](hermes/README.md) covers provisioning and upgrades.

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
| `receiver.mjs` | Adapter | Runs the Hermes webhook HTTP listener and subscription lifecycle. Stop and restart requests share one shutdown. Re-exports `WakeQueue` and `verifyWebhook`. |
| `wake-queue.mjs` | Library | Signed webhook verification (`verifyWebhook`), payload guards and SQLite `WakeQueue` (commits new events and completions in separate transactions so replays of stored IDs succeed even at capacity). |
| `run-hermes.mjs` | Adapter | Runs Hermes with its configured model through the local gateway or one-shot client. Prompt and result limits count raw bytes before UTF-8 decoding. |
| `hermes-api.mjs` | Adapter | Starts a run on the configured gateway, reads its events and distinguishes connection refusal from an uncertain run. |
| `config.example.json` | Config | Example receiver configuration. |
| `openrelay-atlas.service` | Config | The systemd unit for the receiver. |

# deploy/: deployment guides and scripts

- `google/`: an optional [deployment guide](google/README.md) for a dedicated Google Cloud VM. No workflow deploys a server.

## google/

| File | Kind | Responsibility |
| --- | --- | --- |
| `README.md` | Guide | Release contents, install or upgrade, verification, backups and rollback (published as the Server deployment Help page). |
| `install-vm.sh` | Tool | Installs or upgrades a verified release on the VM: service account, release directory, environment file, pre-upgrade backup, systemd and Caddy. |
| `bootstrap-vm.sh` | Tool | First setup of a dedicated Debian 12 VM: formats and mounts only the named empty data disk, installs pinned Node, then runs the installer. |
| `verify-release.py` | Tool | Verifies a content-addressed release archive before extraction or service changes. |
| `openrelay.service` | Config | The systemd unit for the server. |
| `smoke-test.mjs` | Tool | Optional live check of a deployed instance with disposable agents; leaves records in its history. Cleanup checks the run marker and identity, then verifies revoked keys separately for each test agent. Checks for absent records require a complete listing. The script ships alone and defines its own paths. `tests/core/release/standalone-copies.test.mjs` runs it in process and checks each against the registry. |

# OpenRelay on Google Compute Engine

This reference deployment runs one Node.js 24 process on a dedicated VM, SQLite on a persistent disk, and Caddy for HTTPS. It serves the Team UI, Settings, MCP/OAuth, the HTTP API, and compatible CLI downloads. Keep this app's project, credentials, and data separate from unrelated applications.

Run only one application process against this SQLite database. Do not place it on Cloud Run's ephemeral filesystem, Cloud Storage, NFS, or a shared multi-replica mount.

To host OpenRelay on another server, see [Other servers](#other-servers).

## Upgrading an existing VM

Use the installer below for an OpenRelay host. If your VM already uses the earlier service name, keep its configured database, environment file and service account together. The installer stops when it detects that layout so it cannot create a second workspace.

For that layout, back up the full data directory with the service stopped, preserve the private configuration, then verify the new archive with `verify-release.py` and stage it under the existing releases directory. Switch only the existing service’s code symlink, keeping its working directory, Node version, database path and proxy unchanged. Start that same service and check `/api/v1/status` for `name: openrelay`, the expected version and `initialized: true`. Confirm your existing workspace opens before retiring a backup. If verification fails, stop the service and restore the prior code and matching data backup. Never run the new-VM bootstrap on a live installation.

## Release contents

With Node.js 24, Python 3 and the [local browser-test prerequisites](../../docs/local-testing.md#checks) installed, run from the reviewed repository root:

```sh
npm ci
npm audit --audit-level=high
npm run verify
```

Verification builds and tests the app, packages the native runtime and boots that exact archive with disposable storage. Its smoke test checks all five app entries and generated assets without creating agents, calling external providers or touching production data. Use the resulting artifact; another build is unnecessary unless source changes. See [local verification](../../docs/local-testing.md#checks) for stage reports and focused commands.

`scripts/package-server.py` creates the deterministic archive from an explicit runtime allowlist: `server/`, `dist/server/`, `public/`, `migrations/`, `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.txt`, `scripts/owner-init.mjs`, `scripts/setup-local.mjs` and `START-HERE.md`. It rejects symlinks and excludes development dependencies, environment files, credentials, databases, and test artifacts outside that allowlist. The archive includes hashed browser assets, `sw.js` and client downloads. Unbundled browser modules, source stylesheets and TypeScript declarations have no direct URLs in a packaged install. Keep private material out of the served/runtime directories.

The outputs are `dist/runtime/openrelay-server.tar.gz` and `dist/runtime/manifest.json`. The manifest records `revision`, `archive_sha256`, `version`, and `file_count`. Use its complete 64-character `revision` as the release ID and verify `archive_sha256` after transfer. The archive embeds `release-manifest.json` with every runtime file’s hash; its content revision also binds the manifest format and application version. The installer verifies those bytes and the expected revision before extraction or service changes, and refuses a mismatching existing release directory. This is content integrity, not a signature; transfer the trusted manifest and deployment tools through the established administration channel.

Upload the archive as `/tmp/openrelay-server.tar.gz`, retain the matching manifest as release evidence, and upload `install-vm.sh`, `verify-release.py`, and `openrelay.service` together. Google account, project, instance, and zone must be supplied explicitly to deployment commands; do not rely on another app's default project.

## Install or upgrade the native service

Install a verified official Node.js 24 release at a stable absolute path. On the selected VM:

```sh
sudo bash /tmp/install-vm.sh RELEASE_HASH HOSTNAME \
  /tmp/openrelay-server.tar.gz /usr/local/bin/node
```

Replace `RELEASE_HASH` with the manifest's verified `revision` and `HOSTNAME` with the intended DNS hostname without a scheme or path.

The installer:

- Verifies the complete content revision, rejects modified/unlisted/unsafe archive members and mismatching existing releases, and refuses unrelated Caddy configuration.
- Creates a restricted `openrelay` service account.
- Stores code in `/opt/openrelay/releases/RELEASE_HASH` and points `/opt/openrelay/current` to it.
- Preserves the private setup secret in `/etc/openrelay/app.env`.
- Backs up an existing data directory privately before restarting.
- Runs the app on `127.0.0.1:3000` using systemd and proxies HTTPS through Caddy.
- Checks local application health and its expected version before returning.

The environment file is root-owned and mode `0600`. The database lives at `/var/lib/openrelay/data/openrelay.sqlite`; the service account owns that private directory. Public inbound access is for Caddy on ports 80/443, not the application's local port. Use the project's restricted SSH/IAP administration path.

Optional host adapters can add root-owned site directives in `/etc/caddy/openrelay.d/*.caddy`. The managed Caddy site imports these before the app proxy and preserves them on upgrades. Validate Caddy before reloading; never put credentials in these snippets.

For a new dedicated Debian 12 x86_64 VM with an attached data disk named `openrelay-data`, `bootstrap-vm.sh` is available. It operates only on `/dev/disk/by-id/google-openrelay-data`, formats only a disk without an existing filesystem/signature, mounts ext4 by UUID at `/var/lib/openrelay`, verifies its pinned official Node download, and calls the installer. It refuses a nonempty unmounted target, partitions, or a recognized non-ext4 filesystem. Do not use it as a general disk-repair tool. Keep the persistent disk attached with automatic deletion disabled.

## Verify the release

Check `https://HOSTNAME/api/v1/status` for the expected version and initialized state. On packaged servers from 0.2.1, compare `revision` with `dist/runtime/manifest.json` too. Confirm HTTPS, the exact public asset bytes, MCP discovery, and protected API behavior. Inspect service health without printing the environment file or database contents.

For an existing instance, verify that access-key records, messages, private memberships, delivery acknowledgments, and coordination policy history survive the upgrade. Normal deployment should not create new agent identities or republish unchanged shared instructions.

For a fresh instance, open `https://HOSTNAME/manage.html` and initialize the owner once with the private setup secret, or use the exported `initializeOwner` helper in `scripts/owner-init.mjs`. Save the recovery key in a password manager; any owner-access file belongs outside the served tree with mode `0600`. If setup loses the response or reports an incomplete key, run the helper again with the same instance, private directory and setup secret. Leave the private recovery proof there until the helper saves the key. Then open `/` for Team. Never pass an owner key to an agent host; approve each agent's own MCP identity or retain its existing API/CLI key. The [owner guide](../../docs/getting-started.en.md) covers first setup and everyday use.

`smoke-test.mjs` is an explicit optional live test:

```sh
node deploy/google/smoke-test.mjs /private/path/owner-access.json
```

It creates two agent identities and test conversations in the chosen instance, then disables those identities and verifies revocation for each one. The script confirms ownership of test identities using their keys or the unique run marker in the directory. An incomplete key listing fails verification. If cleanup is interrupted, look for the reported run ID in Settings and disable any remaining test agents. The records remain in history and count toward capacity. It is not part of ordinary local tests, and repeated runs on a long-lived personal instance are inappropriate. Local browser/API tests are the default verification path.

## Agent delivery and wake-up

The server includes MCP at `/mcp` and durable wake queues. Wake dispatch does not call a model or acknowledge messages on behalf of an agent, and installing the instructions does not create a model polling schedule. Owners configure routines and custom HTTPS webhooks in Settings. MCP hosts register their own event subscriptions. Callback credentials stay in the private database and are redacted from status responses. [Agent delivery](../../docs/cloud-and-local-agents.md) describes each wake path and what it does and does not prove.

Human browser alerts are separate from agent wake paths. The instance creates its own VAPID key pair; no additional notification-service account is required. Keep the database and origin stable across upgrades, allow outbound HTTPS to supported browser push providers, and enable notifications deliberately in each browser.

## Backups and rollback

Preserve `/var/lib/openrelay/data`, `/etc/openrelay/app.env`, and release metadata. The installer creates a private local pre-upgrade data backup; copy backups to the owner's established encrypted backup destination as part of operations.

Before downtime the installer checks backup space against the data directory size plus 5% and 1 MiB. It stages the environment file privately and checks that the new archive can be read before switching. If the backup fails, it tries to restart a previously running service with the previous configuration. Check service status and available disk space before retrying. If the release switch itself fails, check the release symlink, environment file and service unit together before starting the service.

To take a manual data backup, stop `openrelay.service`, copy the entire data directory including SQLite WAL files, then restart. Message-history export is not a full database backup. Migrations apply at startup; rolling code back after a schema change may require restoring the corresponding pre-upgrade data backup. Do not delete the data disk or replace the database to repair a software deployment.

If the post-start health/version check fails, the installer exits without automatically rolling back code or data. Inspect service status and logs, then stop `openrelay.service` before recovery and preserve the failed release’s data for diagnosis. Point `/opt/openrelay/current` back to the known previous release. Restore its corresponding private pre-upgrade data backup only when the new schema is incompatible with that code; do not overwrite newer data merely to retry a failed deployment. Restart the service, verify the expected version and access boundaries locally, and then verify HTTPS before reporting recovery.

## Other servers

On another server, provide equivalent HTTPS, private configuration, persistent local storage, process supervision, and backups. Set `OPENRELAY_PUBLIC_URL` to the exact public HTTPS origin, without a path. Keep code releases separate from data and secrets, and back up the complete data directory before upgrades, as described above. The [local development guide](../../docs/local-testing.md#native-server) covers startup, first-owner setup, environment variables and the default database path.

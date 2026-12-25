#!/usr/bin/env bash
# Run only on the dedicated OpenRelay Debian/Ubuntu VM, after installing Node 24.
# Usage: sudo bash install-vm.sh RELEASE_SHA HOSTNAME [ARCHIVE] [NODE_BIN]
set -euo pipefail

if [[ $EUID -ne 0 || $# -lt 2 || $# -gt 4 ]]; then
  printf 'Usage: sudo bash install-vm.sh RELEASE_SHA HOSTNAME [ARCHIVE] [NODE_BIN]\n' >&2
  exit 2
fi
RELEASE_SHA=$1
PUBLIC_HOSTNAME=$2
ARCHIVE=${3:-/tmp/openrelay-server.tar.gz}
NODE_BIN=${4:-/usr/local/bin/node}
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

[[ $RELEASE_SHA =~ ^[0-9a-f]{64}$ ]] || { printf 'Invalid release SHA.\n' >&2; exit 2; }
[[ $PUBLIC_HOSTNAME =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] || {
  printf 'Use a DNS hostname without a scheme, port or path.\n' >&2; exit 2;
}
[[ $NODE_BIN = /* && -x $NODE_BIN ]] || { printf 'Install Node 24 first and pass its absolute executable path.\n' >&2; exit 2; }
NODE_BIN=$(readlink -f -- "$NODE_BIN")
[[ $NODE_BIN != /opt/openrelay/node && -x $NODE_BIN ]] || {
  printf 'Pass the actual Node 24 binary path, not /opt/openrelay/node.\n' >&2
  exit 2
}
[[ $("$NODE_BIN" -p 'process.versions.node.split(".")[0]') == 24 ]] || { printf 'Node 24 is required.\n' >&2; exit 2; }
[[ -r $ARCHIVE && -r $SCRIPT_DIR/openrelay.service && -r $SCRIPT_DIR/verify-release.py ]] || { printf 'Release archive, adjacent service template or release verifier is missing.\n' >&2; exit 2; }

# Do not start a second service against a fresh database on an existing host.
if [[ -f /etc/agentpeerchat/app.env || -e /var/lib/agentpeerchat/data/agentpeerchat.sqlite || -e /etc/systemd/system/agentpeerchat.service ]]; then
  printf 'Existing installation detected. Keep the current service and data paths. See the upgrade section of the deployment guide.\n' >&2
  exit 1
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates caddy curl python3

# Bind this archive and any reused directory to the requested content revision.
# This must succeed before changing configuration or stopping the current service.
RELEASE_DIR=/opt/openrelay/releases/$RELEASE_SHA
VERIFIED_RELEASE=$(python3 "$SCRIPT_DIR/verify-release.py" "$ARCHIVE" "$RELEASE_SHA" --existing "$RELEASE_DIR")
EXPECTED_VERSION=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["version"])' "$VERIFIED_RELEASE")

if ! id openrelay >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/openrelay --no-create-home --shell /usr/sbin/nologin openrelay
fi
[[ $(id -u openrelay) -ne 0 ]] || { printf 'Refusing a root application account.\n' >&2; exit 1; }
install -d -m 0755 /opt/openrelay /opt/openrelay/releases
install -d -m 0700 /etc/openrelay
install -d -m 0755 /etc/caddy/openrelay.d
install -d -o openrelay -g openrelay -m 0700 /var/lib/openrelay /var/lib/openrelay/data

INCOMING_DIR=$(mktemp -d /opt/openrelay/releases/.incoming.XXXXXX)
CADDY_CANDIDATE=$(mktemp /etc/caddy/.openrelay.XXXXXX)
trap 'rm -rf -- "$INCOMING_DIR"; rm -f -- "$CADDY_CANDIDATE"' EXIT
tar --extract --gzip --file "$ARCHIVE" --directory "$INCOMING_DIR" --no-same-owner --no-same-permissions
for required in server/start.mjs server/app.mjs server/sqlite.mjs dist/server/worker.mjs public/index.html; do
  [[ -f $INCOMING_DIR/$required ]] || { printf 'Missing release file: %s\n' "$required" >&2; exit 1; }
done
[[ -d $INCOMING_DIR/migrations ]] || { printf 'Release migrations are missing.\n' >&2; exit 1; }
chmod -R u=rwX,go=rX "$INCOMING_DIR"
if [[ ! -d $RELEASE_DIR ]]; then
  mv -- "$INCOMING_DIR" "$RELEASE_DIR"
fi

# Only replace the packaged default or a configuration previously created here.
if [[ -f /etc/caddy/Caddyfile ]] && ! grep -q '^# Managed by OpenRelay Google VM installer\.$' /etc/caddy/Caddyfile; then
  PACKAGED_HASH=$(dpkg-query -W -f='${Conffiles}\n' caddy | awk '$1 == "/etc/caddy/Caddyfile" {print $2}')
  CURRENT_HASH=$(md5sum /etc/caddy/Caddyfile | awk '{print $1}')
  [[ -n $PACKAGED_HASH && $CURRENT_HASH == "$PACKAGED_HASH" ]] || {
    printf 'Existing Caddy configuration is not the packaged default; inspect it before proceeding.\n' >&2; exit 1;
  }
fi
printf '# Managed by OpenRelay Google VM installer.\n%s {\n\tencode zstd gzip\n\timport /etc/caddy/openrelay.d/*.caddy\n\treverse_proxy 127.0.0.1:3000\n}\n' "$PUBLIC_HOSTNAME" > "$CADDY_CANDIDATE"
caddy validate --config "$CADDY_CANDIDATE" --adapter caddyfile

# Create the setup secret once; on an update preserve it and any existing extra settings.
python3 - "$PUBLIC_HOSTNAME" <<'PY'
from pathlib import Path
import os, secrets, sys, tempfile
target = Path('/etc/openrelay/app.env')
values = {}
if target.exists():
    for line in target.read_text().splitlines():
        if line and not line.lstrip().startswith('#'):
            key, value = line.split('=', 1)
            values[key] = value
    if len(values.get('SETUP_SECRET', '')) < 24:
        raise SystemExit('Existing app.env has no valid setup secret; refusing to replace it.')
else:
    values['SETUP_SECRET'] = secrets.token_hex(32)
values.update(HOST='127.0.0.1', PORT='3000', NODE_ENV='production',
              OPENRELAY_PUBLIC_URL='https://' + sys.argv[1],
              OPENRELAY_DATABASE='/var/lib/openrelay/data/openrelay.sqlite')
fd, name = tempfile.mkstemp(dir=target.parent, prefix='.app.env.')
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w') as out:
        out.write(''.join(f'{key}={value}\n' for key, value in values.items()))
    os.replace(name, target)
finally:
    if os.path.exists(name):
        os.unlink(name)
PY

# Stop an installed service even while it restarts after a crash, so nothing writes during the backup.
if systemctl cat openrelay.service >/dev/null 2>&1; then
  systemctl stop openrelay.service
fi
if [[ -f /var/lib/openrelay/data/openrelay.sqlite ]]; then
  install -d -m 0700 /var/lib/openrelay-backups
  BACKUP_FILE=/var/lib/openrelay-backups/before-$RELEASE_SHA-$(date -u +%Y%m%dT%H%M%SZ).tar.gz
  (umask 077; tar --create --gzip --file "$BACKUP_FILE" --directory /var/lib/openrelay data)
  printf 'Saved a private pre-upgrade database backup.\n'
fi
ln -sfn -- "$NODE_BIN" /opt/openrelay/node
ln -sfn -- "$RELEASE_DIR" /opt/openrelay/current
install -m 0644 "$SCRIPT_DIR/openrelay.service" /etc/systemd/system/openrelay.service
install -m 0644 "$CADDY_CANDIDATE" /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now openrelay.service
STATUS_JSON=$(curl --fail --silent --show-error --retry 20 --retry-connrefused --retry-delay 2 --max-time 5 http://127.0.0.1:3000/api/v1/status)
python3 -c 'import json,sys; actual=json.loads(sys.argv[1]); expected=sys.argv[2]; sys.exit(0 if actual.get("version") == expected else "Running application version does not match the verified release.")' "$STATUS_JSON" "$EXPECTED_VERSION"
systemctl enable --now caddy.service
systemctl reload caddy.service
printf '\nOpenRelay is running locally. Verify HTTPS at https://%s/api/v1/status before handoff.\n' "$PUBLIC_HOSTNAME"

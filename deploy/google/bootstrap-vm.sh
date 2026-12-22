#!/usr/bin/env bash
# Dedicated Debian 12 x86_64 VM only. Never selects a disk by enumeration order.
# Usage: sudo bash bootstrap-vm.sh RELEASE_SHA HOSTNAME [ARCHIVE]
set -euo pipefail
die() { printf '%s\n' "$1" >&2; exit 1; }
[[ $EUID -eq 0 && $# -ge 2 && $# -le 3 ]] || die 'Usage: sudo bash bootstrap-vm.sh RELEASE_SHA HOSTNAME [ARCHIVE]'
[[ $(uname -m) == x86_64 ]] || die 'This bootstrap requires Linux x86_64.'
RELEASE_SHA=$1
PUBLIC_HOSTNAME=$2
ARCHIVE=${3:-/tmp/openrelay-server.tar.gz}
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ $RELEASE_SHA =~ ^[0-9a-f]{64}$ ]] || die 'Invalid release SHA.'
[[ $PUBLIC_HOSTNAME =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] || die 'Use a DNS hostname without a scheme, port or path.'
[[ -r $ARCHIVE && -r $SCRIPT_DIR/install-vm.sh && -r $SCRIPT_DIR/openrelay.service && -r $SCRIPT_DIR/verify-release.py ]] || die 'Upload the archive, installer, service template and release verifier first.'

[[ ! -e /etc/agentpeerchat/app.env && ! -e /etc/systemd/system/agentpeerchat.service && ! -e /dev/disk/by-id/google-agentpeerchat-data ]] || die 'Existing installation detected. Bootstrap is for a new VM only.'
DISK=/dev/disk/by-id/google-openrelay-data
MOUNT_DIR=/var/lib/openrelay
[[ -b $DISK ]] || die 'The exact named Google persistent data disk is missing.'
[[ ! -L $MOUNT_DIR ]] || die 'Refusing a symlink at the data mount point.'
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl xz-utils e2fsprogs util-linux python3
python3 "$SCRIPT_DIR/verify-release.py" "$ARCHIVE" "$RELEASE_SHA" --existing "/opt/openrelay/releases/$RELEASE_SHA" >/dev/null

DISK_REAL=$(readlink -f -- "$DISK")
[[ $(lsblk -dnro TYPE "$DISK_REAL") == disk ]] || die 'The named data device is not a whole disk.'
[[ $(lsblk -nr -o NAME "$DISK_REAL" | wc -l) -eq 1 ]] || die 'The data disk has partitions; refusing to format or mount it.'
DISK_NUMBER=$(lsblk -dnro MAJ:MIN "$DISK_REAL")
if mountpoint -q "$MOUNT_DIR"; then
  [[ $(findmnt -nro MAJ:MIN --mountpoint "$MOUNT_DIR") == "$DISK_NUMBER" ]] || die 'Another filesystem is already mounted at the data path.'
else
  [[ -z $(lsblk -nro MOUNTPOINTS "$DISK_REAL" | tr -d '[:space:]') ]] || die 'The data disk is already in use at another mount point.'
  if [[ -e $MOUNT_DIR ]]; then
    [[ -d $MOUNT_DIR ]] || die 'The data path is not a directory.'
    [[ -z $(find "$MOUNT_DIR" -mindepth 1 -maxdepth 1 -print -quit) ]] || die 'Refusing to hide existing files under an unmounted data directory.'
  fi
fi

FS_TYPE=''
if FS_TYPE=$(blkid -p -s TYPE -o value "$DISK_REAL"); then
  [[ $FS_TYPE == ext4 ]] || die 'The data disk has a recognized non-ext4 filesystem; it will not be reformatted.'
else
  PROBE_STATUS=$?
  [[ $PROBE_STATUS -eq 2 ]] || die 'Filesystem detection failed; refusing to format.'
  # No filesystem is not enough: partition tables and other signatures must also
  # be absent. Any detection/JSON failure stops the script before mkfs.
  wipefs --no-act --json "$DISK_REAL" | python3 -c 'import json,sys; data=json.load(sys.stdin); sys.exit(0 if data.get("signatures") == [] else "Existing disk signature detected; refusing to format.")'
  [[ -z $(lsblk -nro MOUNTPOINTS "$DISK_REAL" | tr -d '[:space:]') ]] || die 'Refusing to format a mounted disk.'
  mkfs.ext4 -L openrelay "$DISK_REAL"
fi
DISK_UUID=$(blkid -s UUID -o value "$DISK_REAL")
[[ $DISK_UUID =~ ^[0-9a-fA-F-]+$ ]] || die 'Unable to read a safe filesystem UUID.'
if [[ ! -d $MOUNT_DIR ]]; then install -d -m 0755 "$MOUNT_DIR"; fi
python3 - "$DISK_UUID" "$MOUNT_DIR" <<'PY'
from pathlib import Path
import os, sys, tempfile
uuid, mount = sys.argv[1:]
target = Path('/etc/fstab')
text = target.read_text()
source = 'UUID=' + uuid
matching = []
for line in text.splitlines():
    fields = line.split()
    if not fields or fields[0].startswith('#'):
        continue
    if len(fields) > 1 and (fields[0] == source or fields[1] == mount):
        if len(fields) < 3 or fields[:3] != [source, mount, 'ext4']:
            raise SystemExit('Conflicting data-disk fstab entry; refusing to replace it.')
        matching.append(line)
if len(matching) > 1:
    raise SystemExit('Duplicate data-disk fstab entries; inspect before proceeding.')
if not matching:
    fd, name = tempfile.mkstemp(dir='/etc', prefix='.fstab.openrelay.')
    try:
        os.fchmod(fd, target.stat().st_mode & 0o777)
        with os.fdopen(fd, 'w') as output:
            output.write(text.rstrip('\n') + '\n' + source + ' ' + mount + ' ext4 defaults 0 2\n')
        os.replace(name, target)
    finally:
        if os.path.exists(name):
            os.unlink(name)
PY
systemctl daemon-reload
if ! mountpoint -q "$MOUNT_DIR"; then mount "$MOUNT_DIR"; fi
[[ $(findmnt -nro MAJ:MIN --mountpoint "$MOUNT_DIR") == "$DISK_NUMBER" ]] || die 'Data mount verification failed.'

NODE_VERSION=v24.22.3
NODE_PACKAGE=node-$NODE_VERSION-linux-x64
NODE_SHA256=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
NODE_DIR=/opt/$NODE_PACKAGE
NODE_WORK=$(mktemp -d)
trap 'rm -rf -- "$NODE_WORK"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --retry 3 --connect-timeout 15 --max-time 300 \
  "https://nodejs.org/dist/$NODE_VERSION/$NODE_PACKAGE.tar.xz" -o "$NODE_WORK/node.tar.xz"
printf '%s  %s\n' "$NODE_SHA256" "$NODE_WORK/node.tar.xz" | sha256sum --check --status
if [[ -e $NODE_DIR || -L $NODE_DIR ]]; then
  [[ ! -L $NODE_DIR && -x $NODE_DIR/bin/node && $("$NODE_DIR/bin/node" --version) == "$NODE_VERSION" ]] || die 'The Node installation path is already occupied by an unexpected installation.'
else
  tar --extract --xz --file "$NODE_WORK/node.tar.xz" --directory /opt --no-same-owner
fi
[[ -x $NODE_DIR/bin/node && $("$NODE_DIR/bin/node" --version) == "$NODE_VERSION" ]] || die 'The verified Node installation did not report the expected version.'
if [[ -e /usr/local/bin/node || -L /usr/local/bin/node ]]; then
  [[ -L /usr/local/bin/node && $(readlink /usr/local/bin/node) == "$NODE_DIR/bin/node" ]] || die 'Refusing to overwrite an unrelated /usr/local/bin/node.'
else
  install -d -m 0755 /usr/local/bin
  ln -s "$NODE_DIR/bin/node" /usr/local/bin/node
fi

# The application must wait for the persistent data disk after every reboot.
install -d -m 0755 /etc/systemd/system/openrelay.service.d
printf '[Unit]\nRequiresMountsFor=/var/lib/openrelay\n' > /etc/systemd/system/openrelay.service.d/data-disk.conf
bash "$SCRIPT_DIR/install-vm.sh" "$RELEASE_SHA" "$PUBLIC_HOSTNAME" "$ARCHIVE" /usr/local/bin/node

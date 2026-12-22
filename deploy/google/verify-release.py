"""Verify a content-addressed runtime archive before extraction or service changes."""
from pathlib import Path, PurePosixPath
import argparse
import hashlib
import json
import re
import tarfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify(archive_path, expected_revision, existing=None):
    if not re.fullmatch(r'[a-f0-9]{64}', expected_revision):
        raise ValueError('Use the complete 64-character release revision.')
    with tarfile.open(archive_path, 'r:gz') as archive:
        members = {}
        for member in archive.getmembers():
            path = PurePosixPath(member.name)
            if (not member.isfile() or path.is_absolute() or
                    any(part in ('', '.', '..') for part in member.name.split('/')) or
                    member.name in members):
                raise ValueError('Release archive contains an unsafe or duplicate member.')
            members[member.name] = member
        if 'release-manifest.json' not in members:
            raise ValueError('Release archive has no embedded manifest; rebuild the release.')
        manifest_bytes = archive.extractfile(members['release-manifest.json']).read()
        release = json.loads(manifest_bytes)
        if (release.get('format') != 1 or not isinstance(release.get('files'), list) or
                not isinstance(release.get('version'), str) or not release['version']):
            raise ValueError('Invalid release manifest.')
        expected = {}
        metadata = {'format': release['format'], 'version': release['version']}
        revision = hashlib.sha256(b'openrelay-runtime-release\0' + json.dumps(metadata, sort_keys=True, separators=(',', ':')).encode() + b'\0')
        for entry in release['files']:
            name, sha = entry.get('path'), entry.get('sha256')
            if (not isinstance(name, str) or name in expected or name == 'release-manifest.json' or
                    name not in members or not isinstance(sha, str) or not re.fullmatch(r'[a-f0-9]{64}', sha)):
                raise ValueError('Invalid release file entry.')
            if digest(archive.extractfile(members[name]).read()) != sha:
                raise ValueError('Release file content does not match its manifest: ' + name)
            expected[name] = sha
            revision.update(name.encode() + b'\0' + bytes.fromhex(sha))
        if set(members) != set(expected) | {'release-manifest.json'}:
            raise ValueError('Release archive contains unlisted files.')
        if revision.hexdigest() != expected_revision or release.get('revision') != expected_revision:
            raise ValueError('Release revision does not match the archive content.')

    if existing is not None and (existing.exists() or existing.is_symlink()):
        if existing.is_symlink() or not existing.is_dir():
            raise ValueError('Existing release path is not a real directory.')
        actual = {}
        for item in existing.rglob('*'):
            if item.is_symlink():
                raise ValueError('Existing release contains a symlink.')
            if item.is_file():
                actual[item.relative_to(existing).as_posix()] = digest(item.read_bytes())
            elif not item.is_dir():
                raise ValueError('Existing release contains a special file.')
        # A matching older release may predate embedded manifests. Its exact
        # payload still proves identity; arbitrary extra files never do.
        if 'release-manifest.json' in actual:
            expected['release-manifest.json'] = digest(manifest_bytes)
        if actual != expected:
            raise ValueError('Existing release directory does not match the supplied archive.')
    return {'revision': expected_revision, 'version': release['version'], 'file_count': len(members)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('revision')
    parser.add_argument('--existing', type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.archive, args.revision, args.existing)))
    except (OSError, ValueError, KeyError, AttributeError, tarfile.TarError) as error:
        raise SystemExit(str(error))

"""Package the built native server; only the explicit runtime allowlist is shipped."""
from pathlib import Path
import argparse
import gzip
import hashlib
import io
import json
import re
import tarfile
from tempfile import TemporaryDirectory

repo = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, default=repo / 'dist/runtime')
args = parser.parse_args()

# Only package runtime file types in their intended locations. A developer's
# configuration, database or backup in a runtime directory must stop the build.
runtime_paths = (
    r'server/(?:[a-z0-9-]+\.mjs|README\.md)',
    r'migrations/[0-9]{4}(?:_[a-z0-9_]+)?\.sql',
    r'public/[a-zA-Z0-9-]+\.(?:html|js|css|svg|png|woff2|md)',
    r'public/(?:types|emoji-data)\.d\.ts',
    r'public/(?:Inter|Unicode)-LICENSE\.txt',
    r'public/(?:manifest\.webmanifest|openapi\.json|openrelay-release\.json)',
    r'public/(?:openrelay|install)\.mjs',
    r'public/openrelay-(?:source|cli)\.tgz',
    r'public/assets/[a-z0-9-]+\.[a-f0-9]{12}\.(?:css|js)(?:\.(?:br|gz))?',
    r'public/avatars/[a-z0-9-]+\.svg',
    r'public/references/[a-z0-9-]+\.md',
)


def check_path(path):
    if path.is_symlink() or path.resolve() != path:
        raise SystemExit(f'Refusing symlink in runtime: {path.relative_to(repo)}')


def add_file(tar, name, data):
    info = tarfile.TarInfo(name)
    info.size, info.mode, info.mtime = len(data), 0o644, 0
    tar.addfile(info, io.BytesIO(data))


# An existing directory alone does not guarantee a usable runtime.
required_entries = {'server': 'start.mjs', 'public': 'index.html', 'migrations': '*.sql'}
files = []
for name in (
    'server', 'dist/server/worker.mjs', 'public', 'migrations', 'LICENSE',
    'NOTICE', 'THIRD_PARTY_NOTICES.txt', 'scripts/owner-init.mjs',
    'scripts/setup-local.mjs', 'START-HERE.md',
):
    item = repo / name
    check_path(item)
    if name not in required_entries:
        if not item.is_file():
            raise SystemExit(f'Missing {name}; run npm run build:server first.')
        files.append(item)
        continue
    for path in sorted(item.rglob('*')):
        check_path(path)
        if path.is_dir() or path.name == '.DS_Store':
            continue
        relative = path.relative_to(repo).as_posix()
        if not path.is_file() or not any(re.fullmatch(pattern, relative) for pattern in runtime_paths):
            raise SystemExit(f'Unexpected runtime file: {relative}. Move it out or review the release allowlist.')
        # The page bundles contain the browser modules and styles. Only the service
        # worker is loaded directly. Validate all paths above, even the build inputs.
        if path.parent == repo / 'public' and path.suffix in ('.js', '.css', '.ts') and path.name != 'sw.js':
            continue
        files.append(path)
    required = required_entries[name]
    if not any(path.parent == item and path.match(required) for path in files):
        raise SystemExit(f'Missing {name}/{required}; cannot package an incomplete runtime.')

version = json.loads((repo / 'package.json').read_text())['version']
metadata = {'format': 1, 'version': version}
manifest = hashlib.sha256(b'openrelay-runtime-release\0' + json.dumps(metadata, sort_keys=True, separators=(',', ':')).encode() + b'\0')
entries = []
args.output.mkdir(parents=True, exist_ok=True)
archive = args.output / 'openrelay-server.tar.gz'
# Hash exactly the bytes going into the archive. Keep the last complete archive on read errors.
with TemporaryDirectory(dir=args.output) as directory:
    pending = Path(directory) / archive.name
    with pending.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w|') as tar:
        for path in files:
            relative = path.relative_to(repo).as_posix()
            data = path.read_bytes()
            digest = hashlib.sha256(data).digest()
            entries.append({'path': relative, 'sha256': digest.hex()})
            manifest.update(relative.encode() + b'\0' + digest)
            add_file(tar, relative, data)
        release = {
            'format': 1,
            'revision': manifest.hexdigest(),
            'version': version,
            'files': entries,
        }
        add_file(tar, 'release-manifest.json', (json.dumps(release, indent=2) + '\n').encode())
    pending.replace(archive)

result = {
    'revision': manifest.hexdigest(),
    'archive_sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
    'archive': archive.name,
    'version': release['version'],
    'file_count': len(files) + 1,
}
(args.output / 'manifest.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result))

"""Package the built native server; only the explicit runtime allowlist is shipped."""
from pathlib import Path
import argparse
import gzip
import hashlib
import io
import json
import re
import tarfile

repo = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, default=repo / 'dist/runtime')
args = parser.parse_args()

# Only package runtime file types in their intended locations. A developer's
# configuration, database or backup in a runtime directory must stop the build.
runtime_paths = (
    r'server/(?:[a-z0-9-]+\.mjs|README\.md|download-aliases\.json)',
    r'migrations/[0-9]{4}(?:_[a-z0-9_]+)?\.sql',
    r'public/[a-zA-Z0-9-]+\.(?:html|js|css|svg|png|woff2|md)',
    r'public/(?:types|emoji-data)\.d\.ts',
    r'public/(?:Inter|Unicode)-LICENSE\.txt',
    r'public/(?:manifest\.webmanifest|openapi\.json|(?:openrelay|agentpeerchat)-release\.json)',
    r'public/(?:(?:openrelay|agentgram|agentpeerchat|agentpenpal)(?:-runtime)?|install)\.mjs',
    r'public/(?:openrelay-(?:(?:legacy|previous)-)?(?:source|cli)|agent(?:gram|penpal)-cli)\.tgz',
    r'public/assets/[a-z0-9-]+\.[a-f0-9]{12}\.(?:css|js)(?:\.gz)?',
    r'public/avatars/[a-z0-9-]+\.svg',
    r'public/references/[a-z0-9-]+\.md',
)


def check_path(path):
    if path.is_symlink() or path.resolve() != path:
        raise SystemExit(f'Refusing symlink in runtime: {path.relative_to(repo)}')


files = []
for name in (
    'server', 'dist/server/worker.mjs', 'public', 'migrations', 'LICENSE',
    'NOTICE', 'THIRD_PARTY_NOTICES.txt', 'scripts/owner-init.mjs',
    'scripts/setup-local.mjs', 'START-HERE.md',
):
    item = repo / name
    check_path(item)
    if not item.exists():
        raise SystemExit(f'Missing {name}; run npm run build:server first.')
    if item.is_file():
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

# Only drop exact copies. Validate both paths against the checked file list before reading.
aliases = json.loads((repo / 'server/download-aliases.json').read_text())
for alias, target in aliases.items():
    duplicate, original = repo / 'public' / alias, repo / 'public' / target
    if target in aliases or duplicate not in files or original not in files:
        raise SystemExit(f'Invalid download alias: {alias} -> {target}')
    if duplicate.read_bytes() != original.read_bytes():
        raise SystemExit(f'Download alias differs from {target}: {alias}')
    files.remove(duplicate)

version = json.loads((repo / 'package.json').read_text())['version']
metadata = {'format': 1, 'version': version}
manifest = hashlib.sha256(b'openrelay-runtime-release\0' + json.dumps(metadata, sort_keys=True, separators=(',', ':')).encode() + b'\0')
entries = []
for path in files:
    relative = path.relative_to(repo).as_posix()
    digest = hashlib.sha256(path.read_bytes()).digest()
    entries.append({'path': relative, 'sha256': digest.hex()})
    manifest.update(relative.encode() + b'\0' + digest)

release = {
    'format': 1,
    'revision': manifest.hexdigest(),
    'version': version,
    'files': entries,
}
args.output.mkdir(parents=True, exist_ok=True)
archive = args.output / 'openrelay-server.tar.gz'
with archive.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w|') as tar:
    for path in files:
        data = path.read_bytes()
        info = tarfile.TarInfo(path.relative_to(repo).as_posix())
        info.size, info.mode, info.mtime = len(data), 0o644, 0
        tar.addfile(info, io.BytesIO(data))
    data = (json.dumps(release, indent=2) + '\n').encode()
    info = tarfile.TarInfo('release-manifest.json')
    info.size, info.mode, info.mtime = len(data), 0o644, 0
    tar.addfile(info, io.BytesIO(data))

result = {
    'revision': manifest.hexdigest(),
    'archive_sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
    'archive': archive.name,
    'version': release['version'],
    'file_count': len(files) + 1,
}
(args.output / 'manifest.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result))

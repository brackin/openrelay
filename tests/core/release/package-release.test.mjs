import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, copyFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
const exec = promisify(execFile);
const verifier = resolve('deploy/google/verify-release.py');

async function fixture(t) {
  const root = await tempDirectory(t, 'apc-release-contract-');
  for (const name of ['scripts', 'server', 'dist/server', 'public', 'migrations'])
    await mkdir(join(root, name), { recursive: true });
  await copyFile('scripts/package-server.py', join(root, 'scripts/package-server.py'));
  for (const [path, value] of Object.entries({
    'public/openrelay.mjs': 'fixture client',
    'public/sw.js': 'fixture service worker',
    'server/start.mjs': 'fixture server',
    'dist/server/worker.mjs': 'fixture worker',
    'public/index.html': '<html>Fixture</html>',
    'migrations/0001.sql': 'CREATE TABLE fixture(id);',
    LICENSE: 'Fixture license',
    NOTICE: 'Fixture credit',
    'THIRD_PARTY_NOTICES.txt': 'Dependency terms',
    'scripts/owner-init.mjs': 'fixture owner',
    'scripts/setup-local.mjs': 'fixture setup',
    'START-HERE.md': 'Getting started',
    '.dev.vars': 'LOCAL_ONLY',
    'package.json': '{"version":"1.2.3-fixture"}',
    '.env': 'PRIVATE_MUST_NOT_SHIP',
    'private.sqlite': 'PRIVATE_MUST_NOT_SHIP',
  }))
    await writeFile(join(root, path), value);
  const pack = async () =>
    JSON.parse((await exec('python3', [join(root, 'scripts/package-server.py')])).stdout);
  const manifest = await pack(),
    archive = join(root, 'dist/runtime/openrelay-server.tar.gz');
  const verify = (file = archive, revision = manifest.revision, existing) =>
    exec('python3', [verifier, file, revision, ...(existing ? ['--existing', existing] : [])]);
  return { root, pack, manifest, archive, verify };
}

test('release packaging is deterministic, excludes private paths and binds the complete payload', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.pack(), f.manifest);
  const status = JSON.parse((await f.verify()).stdout);
  assert.equal(status.version, '1.2.3-fixture');
  assert.equal(status.file_count, f.manifest.file_count);
  const listing = (await exec('tar', ['-tzf', f.archive])).stdout;
  assert.match(listing, /release-manifest.json/);
  assert.match(listing, /public\/sw\.js/);
  assert.match(listing, /public\/openrelay\.mjs/);
  for (const name of [
    'LICENSE',
    'NOTICE',
    'THIRD_PARTY_NOTICES.txt',
    'setup-local.mjs',
    'START-HERE.md',
  ])
    assert.ok(
      listing.split('\n').some((path) => path.split('/').pop() === name),
      name,
    );
  assert.doesNotMatch(listing, /private.sqlite|\.env|\.dev\.vars|package-server.py/);
  const directory = join(f.root, 'existing');
  await mkdir(directory);
  await exec('tar', ['-xzf', f.archive, '-C', directory]);
  await f.verify(f.archive, f.manifest.revision, directory);
  await writeFile(join(directory, 'server/start.mjs'), 'different installed payload');
  await assert.rejects(
    f.verify(f.archive, f.manifest.revision, directory),
    /Existing release directory does not match/,
  );
  await assert.rejects(f.verify(f.archive, 'f'.repeat(64)), /revision does not match/);
  await assert.rejects(
    f.verify(f.archive, f.manifest.revision.slice(0, 12)),
    /complete 64-character/,
  );
  await symlink(join(f.root, '.env'), join(f.root, 'public/private.json'));
  await assert.rejects(f.pack(), /Refusing symlink/);
});

test('release packaging reads each payload once and preserves the previous archive on a read error', async (t) => {
  const f = await fixture(t);
  const inspect = `import runpy, sys
from pathlib import Path
mode = sys.argv.pop()
target = str(Path('server/start.mjs').resolve())
opened = 0
def observe(event, args):
    global opened
    # Count the file object, ignoring the separate low-level descriptor event.
    if event == 'open' and args[0] == target and args[1]:
        opened += 1
        if mode == 'fail':
            raise OSError('fixture read error')
sys.addaudithook(observe)
runpy.run_path('scripts/package-server.py', run_name='__main__')
assert opened == 1, opened
`;
  const run = (mode) => exec('python3', ['-c', inspect, mode], { cwd: f.root });
  assert.deepEqual(JSON.parse((await run('check')).stdout), f.manifest);
  await assert.rejects(run('fail'), /fixture read error/);
  await f.verify();
});

test('installer verifier refuses changed, unlisted, traversing, linked and duplicate archive members', async (t) => {
  const f = await fixture(t);
  const rewrite = `import io,json,sys,tarfile
source,target,mode=sys.argv[1:]
with tarfile.open(source,'r:gz') as src,tarfile.open(target,'w:gz') as dst:
 for item in src.getmembers():
  if mode=='manifest_missing' and item.name=='release-manifest.json': continue
  data=src.extractfile(item).read()
  if mode=='changed' and item.name=='server/start.mjs': data=b'tampered'; item.size=len(data)
  if mode in ('version','format') and item.name=='release-manifest.json':
   metadata=json.loads(data); metadata[mode]='99.0.0-corrupted' if mode=='version' else 99
   data=json.dumps(metadata).encode(); item.size=len(data)
  dst.addfile(item,io.BytesIO(data))
 if mode not in ('changed','manifest_missing','version','format'):
  item=tarfile.TarInfo({'extra':'unlisted.txt','traversal':'../outside.txt','duplicate':'server/start.mjs','symlink':'public/link.js'}[mode])
  if mode=='symlink': item.type=tarfile.SYMTYPE; item.linkname='/private/secret'; dst.addfile(item)
  else: item.size=1; dst.addfile(item,io.BytesIO(b'x'))
`;
  for (const mode of [
    'changed',
    'extra',
    'traversal',
    'duplicate',
    'symlink',
    'manifest_missing',
    'version',
    'format',
  ]) {
    const archive = join(f.root, mode + '.tar.gz');
    await exec('python3', ['-c', rewrite, f.archive, archive, mode]);
    await assert.rejects(
      f.verify(archive),
      /does not match|unlisted|unsafe|duplicate|no embedded manifest|Invalid release manifest/,
      mode,
    );
  }
});

test('deployment invokes content verification before extraction, configuration changes and service stop', async () => {
  const install = await readFile('deploy/google/install-vm.sh', 'utf8');
  const guard = install.indexOf('VERIFIED_RELEASE=$(python3');
  for (const action of ['tar --extract', 'python3 - "$PUBLIC_HOSTNAME"', 'systemctl stop'])
    assert.ok(guard >= 0 && guard < install.indexOf(action), action);
  assert.match(install, /actual\.get\("version"\) == expected/);
  const bootstrap = await readFile('deploy/google/bootstrap-vm.sh', 'utf8');
  const verify = bootstrap.indexOf('python3 "$SCRIPT_DIR/verify-release.py"');
  assert.ok(verify >= 0 && verify < bootstrap.indexOf('mkfs.ext4'));
});

test('runtime folders reject stray config and backups and omit unrelated build files', async (t) => {
  const f = await fixture(t);
  for (const input of ['.DS_Store', 'app.js', 'design-system.css', 'types.d.ts'])
    await writeFile(join(f.root, 'public', input), 'build input');
  await writeFile(join(f.root, 'dist/server/local.sqlite'), 'not part of the worker');
  assert.deepEqual(await f.pack(), f.manifest);
  for (const name of [
    'public/.env',
    'public/private.json',
    'public/unexpected.mjs',
    'server/backup.sqlite-wal',
    'migrations/0001.sql.bak',
  ]) {
    const path = join(f.root, name);
    await writeFile(path, 'disposable private file');
    await assert.rejects(f.pack(), /Unexpected runtime file/);
    await rm(path);
  }
});

test('missing runtime entry points cannot replace a working archive', async (t) => {
  const f = await fixture(t);
  for (const name of ['server/start.mjs', 'public/index.html', 'migrations/0001.sql']) {
    const path = join(f.root, name);
    const original = await readFile(path);
    await rm(path);
    await assert.rejects(f.pack(), /Missing/, name);
    await writeFile(path, original);
  }
  const worker = join(f.root, 'dist/server/worker.mjs');
  await rm(worker);
  await mkdir(worker);
  await assert.rejects(f.pack(), /Missing dist\/server\/worker\.mjs/);
  await f.verify();
});

test('VM upgrade failures respect the database migration boundary', async (t) => {
  const install = await readFile('deploy/google/install-vm.sh', 'utf8');
  const cleanup = install.slice(install.indexOf('BACKUP_TEMP='), install.indexOf('tar --extract'));
  const backup = install.slice(
    install.indexOf('# Create the setup secret once'),
    install.indexOf('ln -sfn -- "$NODE_BIN"'),
  );
  const start = install.slice(install.indexOf('PHASE=startup'), install.indexOf('PHASE=proxy'));
  for (const failure of ['space', 'archive', 'health']) {
    const root = await tempDirectory(t, 'openrelay-upgrade-');
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data/openrelay.sqlite'), 'fixture');
    const prior = 'SETUP_SECRET=local-test-value-longer-than-24\nEXTRA=previous\n';
    await writeFile(join(root, 'app.env'), prior);
    await writeFile(join(root, 'candidate'), 'new');
    // Execute only the backup and health phases in a disposable tree.
    const body = (cleanup + backup + start)
      .replaceAll('/var/lib/openrelay-backups', root + '/backups')
      .replaceAll('/var/lib/openrelay', root)
      .replaceAll('/etc/openrelay', root);
    const harness = `set -euo pipefail
  PUBLIC_HOSTNAME=example.test
  INCOMING_DIR="$PWD/incoming" CADDY_CANDIDATE="$PWD/proxy" ENV_CANDIDATE="$PWD/candidate" RELEASE_SHA=test
  systemctl(){ echo "$*" >>calls; }
  du(){ printf '42\\tdata\\n'; }
  df(){ echo ${failure === 'space' ? 0 : 9999999}; }
  tar(){ ${failure === 'archive' ? 'return 1' : 'command tar "$@"'}; }
  curl(){ return 1; }
  ${body}`;
    await assert.rejects(exec('bash', ['-c', harness], { cwd: root }), (err) => {
      assert.match(
        err.stderr,
        {
          space: /Insufficient backup space/,
          archive: /Backup failed/,
          health: /may have migrated/,
        }[failure],
      );
      return true;
    });
    const calls = await readFile(join(root, 'calls'), 'utf8').catch(() => '');
    assert.equal(calls.includes('stop openrelay.service'), failure !== 'space');
    assert.equal(calls.includes('start openrelay.service'), failure === 'archive');
    const values = await readFile(join(root, 'app.env'), 'utf8');
    if (failure === 'health') {
      assert.ok(values.startsWith(prior));
      assert.match(values, /^OPENRELAY_PUBLIC_URL=https:\/\/example.test$/m);
    } else assert.equal(values, prior);
  }
});

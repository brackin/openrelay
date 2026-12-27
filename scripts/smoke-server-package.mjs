// @ts-check
// Boot only the unpacked release, with disposable storage and no agent identities.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';

const exec = promisify(execFile);
const archive = resolve(process.argv[2] || 'dist/runtime/openrelay-server.tar.gz');
const manifest = JSON.parse(await readFile(join(dirname(archive), 'manifest.json'), 'utf8'));
assert.equal(
  createHash('sha256')
    .update(await readFile(archive))
    .digest('hex'),
  manifest.archive_sha256,
  'archive checksum',
);
const verifier = fileURLToPath(new URL('../deploy/google/verify-release.py', import.meta.url));
await exec('python3', [verifier, archive, manifest.revision]);
const directory = await mkdtemp(join(tmpdir(), 'openrelay-release-smoke-'));
// The stop handler closes over the exact child even on failed startup.
/** @type {(() => Promise<void>) | undefined} */
let stop;
try {
  await exec('tar', ['-xzf', archive, '-C', directory]);
  await exec('python3', [verifier, archive, manifest.revision, '--existing', directory]);
  // Exercise the first-run path using only files that shipped in the archive.
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', () => done(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (socket.address()).port;
  await new Promise((done) => socket.close(done));
  const base = 'http://127.0.0.1:' + port;
  // Do not inherit production configuration, Node preload hooks or proxy settings.
  const child = spawn(process.execPath, ['server/start.mjs', '--local'], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      HOST: '127.0.0.1',
      PORT: String(port),
      OPENRELAY_DATABASE: join(directory, 'smoke.sqlite'),
      OPENRELAY_PUBLIC_URL: base,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (bytes) => {
    output += bytes;
  });
  child.stderr.on('data', (bytes) => {
    output += bytes;
  });
  const closed = new Promise((done) => child.once('close', done));
  stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
    timer.unref();
    await closed;
    clearTimeout(timer);
  };
  await new Promise((done, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Packaged server did not start: ' + output)),
      15000,
    );
    const ready = () => {
      if (output.includes('server ready at')) {
        clearTimeout(timer);
        done(undefined);
      }
    };
    child.stdout.on('data', ready);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error('Packaged server exited ' + code + ': ' + output));
    });
  });
  const status = /** @type {{ version: string, revision: string, initialized: boolean }} */ (
    await fetch(base + '/api/v1/status').then((response) => response.json())
  );
  assert.equal(status.version, manifest.version);
  assert.equal(status.revision, manifest.revision);
  assert.equal((await fetch(base + '/release-manifest.json')).status, 404);
  assert.equal(status.initialized, false);
  assert.equal((await fetch(base + '/.dev.vars')).status, 404);
  assert.equal((await fetch(base + '/api/v1/inbox')).status, 401);
  assert.equal((await fetch(base + '/.well-known/oauth-protected-resource/mcp')).status, 200);
  const visited = new Set();
  /** @param {string} path */
  async function asset(path, file = path === '/' ? 'index.html' : path.slice(1)) {
    if (visited.has(path)) return;
    visited.add(path);
    const immutable = path.startsWith('/assets/');
    const response = await fetch(
      base + path,
      immutable ? { headers: { 'Accept-Encoding': 'br, gzip' } } : {},
    );
    assert.equal(response.status, 200, path);
    if (immutable) assert.equal(response.headers.get('content-encoding'), 'br', path);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(bytes, await readFile(join(directory, 'public', file)), path);
    if (path === '/' || path.endsWith('.html')) {
      for (const match of bytes.toString().matchAll(/(?:src|href)="(\/assets\/[^"?#]+)"/g))
        await asset(match[1]);
    }
  }
  for (const path of [
    '/',
    '/manage.html',
    '/agents.html',
    '/mcp-connect.html',
    '/guide.html',
    '/protocol.html',
    '/sw.js',
    '/openrelay-cli.tgz',
    '/openrelay-source.tgz',
    '/openrelay-release.json',
    '/openrelay-skill.md',
  ])
    await asset(path);
  // The release description names this build and the exact bytes of each CLI download.
  const release = JSON.parse(
    await readFile(join(directory, 'public', 'openrelay-release.json'), 'utf8'),
  );
  assert.equal(release.version, manifest.version);
  for (const artifact of Object.values(release.artifacts)) {
    await asset(artifact.path);
    const bytes = await readFile(join(directory, 'public', artifact.path.slice(1)));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256, artifact.path);
  }
  // Prove the generated setup file is usable and the owner can sign in.
  const { SETUP_SECRET } = parseEnv(await readFile(join(directory, '.dev.vars'), 'utf8'));
  assert.ok(SETUP_SECRET && !output.includes(SETUP_SECRET), 'setup should be private');
  const owner = await fetch(base + '/api/v1/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Taller Norte', setup_secret: SETUP_SECRET }),
  });
  assert.equal(owner.status, 201, 'owner creation');
  const { access_key } = /** @type {{access_key:string}} */ (await owner.json());
  const me = await fetch(base + '/api/v1/me', {
    headers: { Authorization: 'Bearer ' + access_key },
  });
  assert.equal(me.status, 200, 'owner sign-in');
  assert.ok(visited.size > 15, 'app entry pages must reference generated assets');
  console.log(
    `Verified packaged ${manifest.version}: startup, protected API, discovery and ${visited.size} exact public assets.`,
  );
} finally {
  await stop?.();
  await rm(directory, { recursive: true, force: true });
}

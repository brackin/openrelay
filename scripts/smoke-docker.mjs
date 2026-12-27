// @ts-check
// Two different containers, one disposable volume. Never echo the setup file or owner key.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv, promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { checkWorkspace } from './smoke-workspace.mjs';

const [image, manifest] = process.argv.slice(2);
if (!image || image.startsWith('-'))
  throw new Error('Usage: smoke-docker.mjs IMAGE [manifest.json]');
const release = manifest ? JSON.parse(await readFile(manifest, 'utf8')) : pkg;
if (release.version !== pkg.version || (manifest && !/^[0-9a-f]{64}$/.test(release.revision)))
  throw new Error('Release manifest must match package.json and include a revision.');

const exec = promisify(execFile);
/** @param {...string} args */
const docker = async (...args) => (await exec('docker', args, { timeout: 60000 })).stdout.trim();

/** @param {string} id */
async function ready(id) {
  const port = await docker('port', id, '3000/tcp');
  if (!/^127\.0\.0\.1:\d+$/.test(port)) throw new Error('Expected a loopback-only port.');
  const base = 'http://' + port;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const status = await fetch(base + '/api/v1/status', {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    }).catch(() => undefined);
    if (status?.ok) return base;
    await delay(250);
  }
  throw new Error('Docker image did not start in 15 seconds.');
}

/** @param {Awaited<ReturnType<typeof checkWorkspace>>} [owner] */
async function boot(owner) {
  const id = await docker(
    'create',
    '-p',
    '127.0.0.1::3000',
    '-e',
    'OPENRELAY_ENV_FILE=/data/.dev.vars',
    '-e',
    'OPENRELAY_PUBLIC_URL=http://127.0.0.1:3000',
    '--mount',
    `type=volume,source=${volume},target=/data`,
    image,
    'node',
    'server/start.mjs',
    '--local',
  );
  try {
    await docker('start', id);
    const base = await ready(id);
    const credential =
      owner ?? parseEnv(await docker('exec', id, 'cat', '/data/.dev.vars')).SETUP_SECRET;
    if (!credential) throw new Error('Missing setup secret in disposable container.');
    const result = await checkWorkspace(base, release, credential);
    await docker('stop', id);
    return result;
  } finally {
    await docker('rm', '-fv', id);
  }
}

const volume = await docker('volume', 'create');
try {
  const owner = await boot();
  await boot(owner);
  console.log(`Verified ${image} ${pkg.version}: first run and owner sign-in after replacement.`);
} finally {
  await docker('volume', 'rm', volume);
}

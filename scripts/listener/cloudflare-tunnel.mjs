// @ts-check
// Optional ingress only. Periodic checks and the durable mailbox do not wait
// for this process, its download, DNS, or Cloudflare's edge connection.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { findExecutable } from '../shared/executables.mjs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeState, backoff, pause } from '../shared/private-state.mjs';

const release = '2026.9.1';
// Status reasons stay short, single-line and secret-free, so operators can tell an
// environment problem from a product bug without exposing tokens or signing keys.
/** @type {(error: { message?: unknown } | null | undefined, fallback: string) => string} */
export const failureReason = (error, fallback) =>
  (error instanceof Error ? error.message : '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 200) || fallback;
const executable = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
const sha = (data) => createHash('sha256').update(data).digest('hex');
function platformAsset() {
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'arm' }[process.arch];
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform];
  if (!arch || !platform)
    throw Error('No cloudflared build for this host; outbound receiving remains active.');
  const assetName =
    `cloudflared-${platform}-${arch}` +
    (platform === 'windows' ? '.exe' : platform === 'darwin' ? '.tgz' : '');
  return { platform, assetName };
}
async function cachedBinary({ manifest, assetName, binary }) {
  try {
    const saved = JSON.parse(await readFile(manifest, 'utf8'));
    if (
      saved.asset === assetName &&
      /^[a-f0-9]{64}$/.test(saved.sha256) &&
      sha(await readFile(binary)) === saved.sha256
    )
      return binary;
  } catch {}
}
async function downloadAsset(assetName, { fetchImpl, signal }) {
  /** @type {(url: string | URL) => Promise<Response>} */
  const get = async (url) => {
    const response = await fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenRelay' },
    });
    if (!response.ok) throw Error('Official cloudflared download unavailable.');
    return response;
  };
  const metadata =
    /** @type {{ assets?: { name: string, digest?: string, browser_download_url: string }[] }} */ (
      await (
        await get(`https://api.github.com/repos/cloudflare/cloudflared/releases/tags/${release}`)
      ).json()
    );
  const asset = metadata.assets?.find((item) => item.name === assetName);
  if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest))
    throw Error('Official cloudflared checksum unavailable.');
  const download = new URL(asset.browser_download_url);
  if (
    download.origin !== 'https://github.com' ||
    download.pathname !== `/cloudflare/cloudflared/releases/download/${release}/${assetName}`
  )
    throw Error('Unexpected cloudflared download origin.');
  return checkedBytes(await get(download), asset.digest);
}
/** @param {Response} response @param {string} digest */
async function checkedBytes(response, digest) {
  let length = 0;
  const chunks = [];
  if (!response.body) throw Error('Official cloudflared download unavailable.');
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 100 * 1024 * 1024) throw Error('cloudflared download too large.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if ('sha256:' + sha(bytes) !== digest) throw Error('cloudflared checksum mismatch.');
  return bytes;
}
/**
 * The verified official cloudflared executable: from PATH, the cache, or a checked download.
 * @param {{ root: string, env?: NodeJS.ProcessEnv, signal: AbortSignal, fetchImpl?: typeof fetch }} options
 * @returns {Promise<string>}
 */
export async function cloudflaredBinary({ root, env = process.env, signal, fetchImpl = fetch }) {
  if (env.OPENRELAY_CLOUDFLARED) return env.OPENRELAY_CLOUDFLARED;
  const local = await findExecutable(executable, env);
  if (local) return local;
  const { platform, assetName } = platformAsset();
  const cache = join(root, 'cloudflared', release),
    binary = join(cache, executable),
    manifest = join(cache, 'digest.json');
  if (await cachedBinary({ manifest, assetName, binary })) return binary;
  const bytes = await downloadAsset(assetName, { fetchImpl, signal });
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const temporary = join(cache, randomUUID());
  try {
    await mkdir(temporary, { mode: 0o700 });
    const archive = join(temporary, assetName);
    await writeFile(archive, bytes, { mode: 0o600 });
    let source = archive;
    if (platform === 'darwin') {
      // The archive is the checksum-verified official release; extract one member.
      await new Promise((resolve, reject) => {
        const child = spawn('tar', ['-xzf', archive, '-C', temporary, 'cloudflared'], {
          stdio: 'ignore',
          signal,
        });
        child.once('error', reject);
        child.once('close', (code) =>
          code === 0 ? resolve(undefined) : reject(Error('cloudflared extraction failed.')),
        );
      });
      source = join(temporary, 'cloudflared');
    }
    await chmod(source, 0o700);
    const digest = sha(await readFile(source));
    await rename(source, binary);
    await writeState(manifest, { asset: assetName, sha256: digest });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return binary;
}

/** @param {import('node:child_process').ChildProcess} child */
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, 2000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.kill('SIGTERM');
  });
}
async function tunnelEnvironment(root, env) {
  // Do not inherit the user's tunnel/account configuration or require a login.
  const isolated = join(root, 'cloudflared-home');
  await mkdir(isolated, { recursive: true, mode: 0o700 });
  await writeFile(join(isolated, 'config.yml'), '{}\n', { mode: 0o600 });
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (key.startsWith('TUNNEL_')) delete childEnv[key];
  return { isolated, childEnv };
}

/**
 * @typedef {'starting' | 'ready' | 'retrying' | 'stopped'} TunnelState
 * @typedef {{ readonly state: TunnelState, readonly endpoint: string | null, readonly lastError: string | null, close: () => Promise<void> }} QuickTunnel
 * @typedef {Parameters<typeof startQuickTunnel>[0]} TunnelOptions
 * @typedef {import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>} TunnelChild
 */

/** @param {TunnelChild} child @param {AbortSignal} signal
 * @param {{onReady: TunnelOptions['onReady'], startupMs?: number, publish: (url: string) => void}} options */
async function monitor(child, signal, { onReady, startupMs = 45000, publish }) {
  const attempt = new AbortController();
  const { promise, resolve, reject } = Promise.withResolvers();
  const timeout = setTimeout(() => reject(Error('Tunnel startup timed out.')), startupMs);
  const abort = () => reject(Error('Tunnel stopping.'));
  child.once('error', () => reject(Error('cloudflared could not start.')));
  child.once('close', () => resolve(undefined));
  signal.addEventListener('abort', abort, { once: true });

  async function verify(url) {
    await onReady(url, attempt.signal);
    if (signal.aborted || attempt.signal.aborted || child.exitCode !== null || child.signalCode)
      return;
    clearTimeout(timeout);
    publish(url);
  }

  /** @type {string | undefined} */
  let candidate;
  let registered = false;
  /** @type {Promise<void> | undefined} */
  let readyTask;
  // Readline joins split writes. The URL and registration can arrive on either stream in any order.
  function line(value) {
    if (readyTask) return;
    candidate ??= value
      .slice(-8192)
      .match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b/i)?.[0];
    registered ||= value.includes('Registered tunnel connection');
    if (candidate && registered)
      readyTask = verify(candidate).catch(() =>
        reject(Error('Tunnel endpoint verification failed.')),
      );
  }
  const readers = [child.stdout, child.stderr].map((input) =>
    createInterface({ input }).on('line', line),
  );
  try {
    if (signal.aborted) abort();
    await promise;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    attempt.abort();
    for (const reader of readers) reader.close();
    await stopChild(child);
    await readyTask;
  }
}

/** @param {TunnelOptions} options @param {AbortSignal} signal @param {(url: string) => void} publish */
async function runTunnel(options, signal, publish) {
  const {
    root,
    env = process.env,
    origin,
    resolveBinary = cloudflaredBinary,
    spawnImpl = spawn,
    onReady,
    startupMs,
  } = options;
  const binary = await resolveBinary({ root, env, signal });
  signal.throwIfAborted();
  const { isolated, childEnv } = await tunnelEnvironment(root, env);
  signal.throwIfAborted();
  const child = spawnImpl(
    binary,
    [
      '--no-autoupdate',
      'tunnel',
      '--config',
      join(isolated, 'config.yml'),
      '--url',
      origin,
      '--protocol',
      'http2',
    ],
    { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return monitor(child, signal, { onReady, startupMs, publish });
}

/**
 * Keeps a Cloudflare quick tunnel to `origin` up, retrying with backoff until closed.
 * @param {{ origin: string, root: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal,
 *   onReady: (endpoint: string, signal: AbortSignal) => Promise<void>, onUnavailable: () => Promise<void>,
 *   resolveBinary?: typeof cloudflaredBinary, spawnImpl?: typeof spawn, startupMs?: number, retryMs?: number }} options
 * @returns {QuickTunnel}
 */
export function startQuickTunnel(options) {
  const { signal: parent, retryMs = 1000, onUnavailable } = options;
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  /** @type {TunnelState} */
  let state = 'starting';
  /** @type {string | null} */
  let endpoint = null;
  /** @type {string | null} */
  let lastError = null;
  let failures = 0;
  const publish = (url) => {
    endpoint = url;
    state = 'ready';
    failures = 0;
    lastError = null;
  };
  const task = (async () => {
    while (!signal.aborted) {
      state = 'starting';
      try {
        await runTunnel(options, signal, publish);
      } catch (error) {
        // The mailbox remains available. Never republish the connector's stderr.
        if (!signal.aborted) lastError = failureReason(error, 'Tunnel attempt failed.');
      }
      endpoint = null;
      state = signal.aborted ? 'stopped' : 'retrying';
      await onUnavailable().catch(() => {});
      if (!signal.aborted) await pause(backoff(failures++, retryMs, 300000), signal);
    }
    state = 'stopped';
  })();
  return {
    get state() {
      return state;
    },
    get endpoint() {
      return endpoint;
    },
    get lastError() {
      return lastError;
    },
    close() {
      controller.abort();
      return task;
    },
  };
}

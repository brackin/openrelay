// @ts-check
// Optional ingress only. Periodic checks and the durable mailbox do not wait
// for this process, its download, DNS, or Cloudflare's edge connection.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { findExecutable } from './executables.mjs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeState, backoff, pause } from './private-state.mjs';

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
function closeReaders(readers) {
  for (const reader of readers) reader.close();
}
/**
 * @typedef {'starting' | 'ready' | 'retrying' | 'stopped'} TunnelState
 * @typedef {{ readonly state: TunnelState, readonly endpoint: string | null, readonly lastError: string | null, close: () => Promise<void> }} QuickTunnel
 */
/**
 * Keeps a Cloudflare quick tunnel to `origin` up, retrying with backoff until closed.
 * @param {{ origin: string, root: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal,
 *   onReady: (endpoint: string, signal: AbortSignal) => Promise<void>, onUnavailable: () => Promise<void>,
 *   resolveBinary?: typeof cloudflaredBinary, spawnImpl?: typeof spawn, startupMs?: number, retryMs?: number }} options
 * @returns {QuickTunnel}
 */
export function startQuickTunnel({
  origin,
  root,
  env = process.env,
  signal,
  onReady,
  onUnavailable,
  resolveBinary = cloudflaredBinary,
  spawnImpl = spawn,
  startupMs = 45000,
  retryMs = 1000,
}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  /** @type {import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>} */
  let child;
  /** @type {TunnelState} */
  let state = 'starting';
  /** @type {string | null} */
  let endpoint = null;
  /** @type {string | null} */
  let lastError = null;
  let closed = false;
  const task = (async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      try {
        state = 'starting';
        const binary = await resolveBinary({ root, env, signal: controller.signal });
        controller.signal.throwIfAborted();
        const { isolated, childEnv } = await tunnelEnvironment(root, env);
        child = spawnImpl(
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
        /** @type {string | null | undefined} */
        let candidate = null;
        let registered = false,
          notified = false,
          buffer = '';
        const lines = [],
          attempt = new AbortController();
        /** @type {Promise<void> | undefined} */ let readyTask;
        try {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => fail(Error('Tunnel startup timed out.')), startupMs);
            const abortAttempt = () => fail(Error('Tunnel stopping.'));
            const finish = (fn) => (value) => {
              clearTimeout(timeout);
              controller.signal.removeEventListener('abort', abortAttempt);
              fn(value);
            };
            const fail = finish(reject),
              done = finish(resolve);
            controller.signal.addEventListener('abort', abortAttempt, { once: true });
            child.once('error', () => fail(Error('cloudflared could not start.')));
            child.once('close', () => done());
            const line = (value) => {
              buffer = (buffer + value + '\n').slice(-8192);
              candidate ??= buffer.match(
                /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b/i,
              )?.[0];
              registered ||= /Registered tunnel connection/.test(buffer);
              if (candidate && registered && !notified) {
                notified = true;
                readyTask = (async () => {
                  await onReady(candidate, attempt.signal);
                  if (
                    controller.signal.aborted ||
                    attempt.signal.aborted ||
                    child.exitCode !== null ||
                    child.signalCode
                  )
                    return;
                  endpoint = candidate;
                  state = 'ready';
                  failures = 0;
                  lastError = null;
                  clearTimeout(timeout);
                })().catch(() => fail(Error('Tunnel endpoint verification failed.')));
              }
            };
            for (const stream of [child.stdout, child.stderr]) {
              const reader = createInterface({ input: stream });
              reader.on('line', line);
              lines.push(reader);
            }
          });
        } finally {
          attempt.abort();
          closeReaders(lines);
          await stopChild(child);
          await readyTask;
        }
        // cloudflared's own stderr is not republished; only our bounded, secret-free reasons are.
      } catch (error) {
        /* Retain mailbox receiving; retry only the acceleration path. */ if (
          !controller.signal.aborted
        )
          lastError = failureReason(error, 'Tunnel attempt failed.');
      }
      endpoint = null;
      state = controller.signal.aborted ? 'stopped' : 'retrying';
      await onUnavailable().catch(() => {});
      if (!controller.signal.aborted)
        await pause(backoff(failures++, retryMs, 300000), controller.signal);
    }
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
    close: async () => {
      if (closed) return task;
      closed = true;
      abort();
      await task;
      signal?.removeEventListener('abort', abort);
    },
  };
}

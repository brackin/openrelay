// @ts-check
// Local wake: one inbox turn inside Atlas's already-running Hermes gateway, through the
// gateway's loopback Runs API, instead of starting a new Hermes client for every wake.
// A gateway that is not listening yet (after a restart) is reported before any run exists, so
// the caller can use the one-shot client, which also starts the gateway for the next wake.
// Everything else fails closed: the receiver restarts the whole Atlas cgroup before a retry.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * @typedef {{ url: string, key_file: string }} HermesApi
 * @typedef {{ base: string, headers: Record<string, string>, signal?: AbortSignal }} Connection
 */

const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{2,5}$/;
const TERMINAL = new Set(['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted']);
const MAX_STREAM_BYTES = 8 * 1024 * 1024;

/** @param {string} code */
const failure = (code) => Object.assign(Error(code), { code });

/** The API's base URL and key; the key file belongs to the agent and is never logged. */
/** @param {HermesApi} api @returns {Promise<Connection>} */
async function connection(api) {
  if (typeof api?.url !== 'string' || !LOOPBACK.test(api.url)) throw failure('invalid_hermes_api');
  const key = (await readFile(api.key_file, 'utf8').catch(() => '')).trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(key)) throw failure('invalid_hermes_api_key');
  return { base: api.url, headers: { Authorization: 'Bearer ' + key } };
}

/** Whether a fetch failed because nothing listens on the port, so no run can have started. */
/** @param {any} error */
const refused = (error) =>
  [error?.cause?.code, error?.cause?.errors?.[0]?.code].includes('ECONNREFUSED');

/**
 * Starts the run under a fresh idempotency key.
 * @param {Connection} c @param {string} prompt
 */
async function startRun(c, prompt) {
  const response = await fetch(c.base + '/v1/runs', {
    method: 'POST',
    headers: { ...c.headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ input: prompt }),
    redirect: 'error',
    signal: c.signal,
  }).catch((error) => {
    throw failure(refused(error) ? 'hermes_api_unavailable' : 'hermes_api_uncertain');
  });
  const body = /** @type {any} */ (await response.json().catch(() => null));
  if (!response.ok || typeof body?.run_id !== 'string' || !body.run_id)
    throw failure('hermes_api_rejected');
  return /** @type {string} */ (body.run_id);
}

/**
 * Yields each JSON event of the run's SSE stream, skipping comments and keepalives.
 * @param {Response} response @returns {AsyncGenerator<Record<string, any>>}
 */
async function* events(response) {
  if (!response.ok || !response.body) throw failure('hermes_api_stream_failed');
  const decoder = new TextDecoder();
  let buffer = '',
    bytes = 0;
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (response.body)) {
    bytes += chunk.length;
    if (bytes > MAX_STREAM_BYTES) throw failure('hermes_api_stream_too_large');
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
      const data = buffer
        .slice(0, end)
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      buffer = buffer.slice(end + 2);
      if (data) yield JSON.parse(data);
    }
  }
}

/**
 * Denies one approval request: a local wake never grants a command that needs approval.
 * @param {Connection} c @param {string} run @param {Record<string, any>} event
 */
async function deny(c, run, event) {
  const response = await fetch(c.base + run + '/approval', {
    method: 'POST',
    headers: { ...c.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      choice: 'deny',
      ...(event.request_id ? { request_id: event.request_id } : {}),
    }),
    signal: c.signal,
  });
  if (!response.ok) throw failure('hermes_api_approval_unresolved');
}

/**
 * Follows the run to its end and returns its own final status and how many tools it used.
 * @param {Connection} c @param {string} runId
 */
async function follow(c, runId) {
  const run = '/v1/runs/' + encodeURIComponent(runId);
  const stream = await fetch(c.base + run + '/events', { headers: c.headers, signal: c.signal });
  let tools = 0;
  for await (const event of events(stream)) {
    if (event.event === 'tool.started') tools++;
    if (event.event === 'approval.request') await deny(c, run, event);
    if (TERMINAL.has(event.event)) break;
  }
  // The run's status is the authority on how it ended, whatever the stream showed.
  const status = await fetch(c.base + run, { headers: c.headers, signal: c.signal });
  return { status: await status.json(), tools };
}

/**
 * A handled inbox run completed and either answered or used a tool.
 * @param {any} status @param {number} tools @param {string} runId
 */
function settled(status, tools, runId) {
  const answered = typeof status?.output === 'string' && status.output.trim() !== '';
  if (status?.status !== 'completed' || (!answered && !tools)) throw failure('hermes_run_failed');
  const session = typeof status.session_id === 'string' && status.session_id;
  return { success: /** @type {const} */ (true), session_id: session || runId };
}

/**
 * Follows a started run to its end. A run this process can no longer follow is asked to stop;
 * the receiver then restarts the whole cgroup, gateway included, before any retry.
 * @param {Connection} c @param {string} runId
 */
async function finish(c, runId) {
  try {
    const { status, tools } = await follow(c, runId);
    return settled(status, tools, runId);
  } catch (error) {
    await fetch(c.base + '/v1/runs/' + encodeURIComponent(runId) + '/stop', {
      method: 'POST',
      headers: c.headers,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
    throw /** @type {any} */ (error)?.code ? error : failure('hermes_api_uncertain');
  }
}

/**
 * Runs one prompt as a new Hermes session in the running gateway, within the run's time budget
 * and until this process is told to stop.
 * @param {HermesApi} api @param {string} prompt @param {{ timeoutMs?: number }} [options]
 */
export async function runHermesApi(api, prompt, { timeoutMs = 900000 } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65536)
    throw failure('invalid_hermes_prompt');
  const controller = new AbortController();
  const c = { ...(await connection(api)), signal: controller.signal };
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  try {
    return await finish(c, await startRun(c, prompt));
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
  }
}

/**
 * The local wake's result, or null when no local API is configured or its gateway is not
 * listening yet, so the caller runs the one-shot client instead.
 * @param {{ api?: HermesApi, timeout_ms?: number }} config @param {string} prompt
 */
export async function localWake(config, prompt) {
  if (!config.api) return null;
  try {
    return await runHermesApi(config.api, prompt, { timeoutMs: config.timeout_ms });
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'hermes_api_unavailable') return null;
    throw error;
  }
}

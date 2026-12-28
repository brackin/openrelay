// @ts-check
// Outbound agent wake stream client for `openrelay listen watch`. Receives body-free SSE hints
// from GET /api/v1/receiver/events and asks the watch loop to check the durable mailbox.
// Keep periodic checks available and report when the realtime path goes away.
import { backoff, pause } from '../shared/private-state.mjs';
import { route } from '../shared/routes.mjs';
import { retryAfterDelay } from '../shared/transport.mjs';

const PERMANENT = new Set([401, 403, 404, 405, 501]);
const MAX_BACKOFF = 30000;
const DEGRADED_AFTER = 3;
const disabled = { connected: () => false, close: async () => {} };

/**
 * Parses an SSE stream into event names, invoking `onEvent` on each blank-line frame boundary.
 * Treat an unauthorized frame like the same HTTP status. Ordinary EOF has no status.
 * @param {ReadableStream<Uint8Array>} body
 * @param {(event: string) => void} onEvent
 */
async function readEvents(body, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '',
    eventName = 'message';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
        continue;
      }
      if (line !== '') continue;
      if (eventName === 'unauthorized') return 401;
      onEvent(eventName);
      eventName = 'message';
    }
  }
  return 0;
}

/**
 * One SSE connection attempt. Keep the server's cooldown when a proxy or hub is busy.
 * @param {{ url: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch, onEvent: (name:string)=>void }} params
 */
async function connectOnce({ url, token, signal, fetchImpl, onEvent }) {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    await response.body?.cancel();
    return {
      status: response.status,
      cooldown: retryAfterDelay(response.headers.get('Retry-After')),
    };
  }
  return { status: await readEvents(response.body, onEvent), cooldown: 0 };
}

/** @typedef {(issue:{code:string,status:number}|null)=>Promise<void>} SaveIssue */
/** @param {SaveIssue | undefined} onIssue */
function streamStatus(onIssue) {
  /** @type {number | null | undefined} */
  let last;
  let saving = Promise.resolve();
  // Persist transitions in order even if the supervisor discards stderr.
  /** @param {number|null} status */
  function report(status) {
    if (status === last) return;
    last = status;
    const issue =
      status === null
        ? null
        : { code: status ? 'receiver_stream_disabled' : 'receiver_stream_degraded', status };
    if (issue) console.warn(JSON.stringify(issue));
    if (onIssue)
      saving = saving
        .then(() => onIssue(issue))
        .catch(() => console.warn(JSON.stringify({ code: 'receiver_stream_status_failed' })));
  }
  return { report, flush: () => saving };
}
/**
 * Starts the optional outbound SSE wake stream. Never throws; stops when `signal` aborts.
 * @param {{ identity: { url: string, token: string }, env?: NodeJS.ProcessEnv, signal: AbortSignal,
 *   onWork: () => unknown, fetchImpl?: typeof fetch, onIssue?:SaveIssue, cooldown?:{until:number} }} options
 */
export function startEventStream({
  identity,
  env = process.env,
  signal,
  onWork,
  onIssue,
  cooldown: streamRetry = { until: 0 },
  fetchImpl = fetch,
}) {
  if (env.OPENRELAY_EVENT_STREAM === '0') return disabled;
  const url = identity.url.replace(/\/$/, '') + '/api/v1' + route('receiver_events').path;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const { report, flush } = streamStatus(onIssue);
  let connected = false;
  const task = (async () => {
    // Re-entering fallback after a native pickup probe must not shorten a
    // cooldown on the stream endpoint itself.
    if (streamRetry.until > Date.now()) await pause(streamRetry.until - Date.now(), combined);
    for (let failures = 0; !combined.aborted;) {
      let outcome = { status: 0, cooldown: 0 };
      const connection = new AbortController();
      const attemptSignal = AbortSignal.any([combined, connection.signal]);
      // A live server emits heartbeats every 20 seconds.
      const idle = setTimeout(() => connection.abort(), 60000);
      try {
        outcome = await connectOnce({
          url,
          token: identity.token,
          signal: attemptSignal,
          fetchImpl,
          onEvent(name) {
            attemptSignal.throwIfAborted();
            if (name !== 'ready' && name !== 'inbox' && name !== 'heartbeat') return;
            connected = true;
            idle.refresh();
            // A proxy can close every stream just after ready. Only a heartbeat
            // resets backoff, even if the next read throws instead of reaching EOF.
            if (name === 'heartbeat') failures = 0;
            if (failures < DEGRADED_AFTER) report(null);
            if (name !== 'heartbeat') onWork();
          },
        });
      } catch {
        if (combined.aborted) break;
        if (connection.signal.aborted) report(0);
      } finally {
        connected = false;
        clearTimeout(idle);
      }
      if (combined.aborted) break;
      const { status, cooldown } = outcome;
      const minimum = Math.max(cooldown, status === 429 ? MAX_BACKOFF : 0);
      streamRetry.until = Date.now() + minimum;
      if (PERMANENT.has(status)) {
        report(status);
        break;
      }
      const delay = backoff(failures++, 1000, MAX_BACKOFF);
      if (failures === DEGRADED_AFTER) report(0);
      await pause(Math.max(minimum, delay), combined);
    }
  })();
  return { connected: () => connected, close: () => closeStream(controller, task, flush) };
}
/** @param {AbortController} controller @param {Promise<void>} task @param {()=>Promise<void>} flush */
async function closeStream(controller, task, flush) {
  controller.abort();
  await task;
  await flush();
}

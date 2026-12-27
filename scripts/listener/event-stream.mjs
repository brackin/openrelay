// @ts-check
// Outbound agent wake stream client for `openrelay listen watch`. Receives body-free SSE hints
// from GET /api/v1/receiver/events and asks the watch loop to check the durable mailbox.
// Keep periodic checks available and report when the realtime path goes away.
import { backoff, pause } from '../shared/private-state.mjs';
import { route } from '../shared/routes.mjs';

const PERMANENT = new Set([401, 403, 404, 405, 501]);

/**
 * Parses an SSE stream into event names, invoking `onEvent` on each blank-line frame boundary.
 * Returns 'unauthorized' if the server ended the session, otherwise 'eof'.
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
      if (eventName === 'unauthorized') return 'unauthorized';
      onEvent(eventName);
      eventName = 'message';
    }
  }
  return 'eof';
}

/**
 * One SSE connection attempt. Returns 'stop' when the server does not support the stream or
 * rejected credentials, 'reconnect' after a live stream closed, or 'retry' on a failed connect.
 * @param {{ url: string, token: string, signal: AbortSignal, onWork: () => unknown, fetchImpl: typeof fetch, report: (status:number|null)=>void, heartbeat:()=>void }} params
 */
async function connectOnce({ url, token, signal, onWork, fetchImpl, report, heartbeat }) {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
  });
  if (PERMANENT.has(response.status)) {
    await response.body?.cancel();
    report(response.status);
    return 'stop';
  }
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    await response.body?.cancel();
    return 'retry';
  }
  let sawReady = false;
  const end = await readEvents(response.body, (name) => {
    heartbeat();
    if (name === 'ready' || name === 'inbox' || name === 'heartbeat') report(null);
    if (name === 'ready' || name === 'inbox') {
      sawReady = true;
      onWork();
    }
  });
  if (end === 'unauthorized') {
    report(401);
    return 'stop';
  }
  return sawReady ? 'reconnect' : 'retry';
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
 *   onWork: () => unknown, fetchImpl?: typeof fetch, onIssue?:SaveIssue }} options
 */
export function startEventStream({
  identity,
  env = process.env,
  signal,
  onWork,
  onIssue,
  fetchImpl = fetch,
}) {
  if (env.OPENRELAY_EVENT_STREAM === '0') return { close: async () => {} };
  const url = identity.url.replace(/\/$/, '') + '/api/v1' + route('receiver_events').path;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const { report, flush } = streamStatus(onIssue);
  const task = (async () => {
    for (let failures = 0; !combined.aborted;) {
      let outcome = 'retry';
      const connection = new AbortController();
      // A live server emits heartbeats every 20 seconds.
      const idle = setTimeout(() => connection.abort(), 60000);
      try {
        outcome = await connectOnce({
          url,
          token: identity.token,
          signal: AbortSignal.any([combined, connection.signal]),
          report,
          heartbeat: () => idle.refresh(),
          onWork,
          fetchImpl,
        });
      } catch {
        if (combined.aborted) break;
        if (connection.signal.aborted) report(0);
      } finally {
        clearTimeout(idle);
      }
      if (outcome === 'stop' || combined.aborted) break;
      if (outcome === 'reconnect') failures = 0;
      else if (failures === 2) report(0);
      await pause(backoff(failures++, 1000, 30000), combined);
    }
  })();
  return {
    async close() {
      controller.abort();
      await task;
      await flush();
    },
  };
}

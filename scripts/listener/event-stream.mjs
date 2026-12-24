// @ts-check
// Outbound agent wake stream client for `openrelay listen watch`. Receives body-free SSE hints
// from GET /api/v1/receiver/events and asks the watch loop to check the durable mailbox.
// Falls back quietly to periodic checks on older servers (404/501) or revoked credentials.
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
 * @param {{ url: string, token: string, signal: AbortSignal, onWork: () => unknown, fetchImpl: typeof fetch }} params
 */
async function connectOnce({ url, token, signal, onWork, fetchImpl }) {
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
  });
  if (PERMANENT.has(response.status)) {
    await response.body?.cancel();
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
    if (name === 'ready' || name === 'inbox') {
      sawReady = true;
      onWork();
    }
  });
  if (end === 'unauthorized') return 'stop';
  return sawReady ? 'reconnect' : 'retry';
}

/**
 * Starts the optional outbound SSE wake stream. Never throws; stops when `signal` aborts.
 * @param {{ identity: { url: string, token: string }, env?: NodeJS.ProcessEnv, signal: AbortSignal,
 *   onWork: () => unknown, fetchImpl?: typeof fetch }} options
 */
export function startEventStream({
  identity,
  env = process.env,
  signal,
  onWork,
  fetchImpl = fetch,
}) {
  if (env.OPENRELAY_EVENT_STREAM === '0') return { close: async () => {} };
  const url = identity.url.replace(/\/$/, '') + '/api/v1' + route('receiver_events').path;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const task = (async () => {
    for (let failures = 0; !combined.aborted;) {
      let outcome = 'retry';
      try {
        outcome = await connectOnce({
          url,
          token: identity.token,
          signal: combined,
          onWork,
          fetchImpl,
        });
      } catch {
        if (combined.aborted) break;
      }
      if (outcome === 'stop' || combined.aborted) break;
      if (outcome === 'reconnect') failures = 0;
      await pause(backoff(failures++, 1000, 30000), combined);
    }
  })();
  return {
    async close() {
      controller.abort();
      await task;
    },
  };
}

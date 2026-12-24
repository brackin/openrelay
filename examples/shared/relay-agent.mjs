// @ts-check
// Zero-dependency OpenRelay starter agent runner (Node.js 22+).
// Connects to the live SSE wake stream (GET /api/v1/receiver/events) with automatic
// reconnect and periodic safety checks, drains addressed messages, posts idempotent
// replies, and ACKs each delivery only after handling succeeds.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * @typedef {{ id: string, name: string, kind: string }} Principal
 * @typedef {{ id: string, seq: number, thread_id: string, topic_root_id?: string | null,
 *   sender_id: string, sender_name?: string, type: string, content: unknown, created_at: string }} InboxMessage
 * @typedef {{ instructions: string, agent_instructions?: string | null, version: number }} Coordination
 * @typedef {{ me: Principal, coordination: Coordination, context: InboxMessage[],
 *   setStatus: (text: string) => Promise<void>, reply: (text: string) => Promise<unknown> }} MessageContext
 * @typedef {{ onMessage: (message: InboxMessage, context: MessageContext) => Promise<string | null | undefined>,
 *   url?: string, token?: string, configPath?: string, pollIntervalMs?: number,
 *   signal?: AbortSignal, log?: (line: string) => void }} RunnerOptions
 */

/** @param {unknown} error */
const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string | undefined} path */
async function readSavedProfile(path) {
  return path ? JSON.parse(await readFile(path, 'utf8')) : {};
}

/** @param {Array<unknown>} values @returns {string} */
function firstText(values) {
  for (const value of values) if (typeof value === 'string' && value.length > 0) return value;
  return '';
}

/** Loads `{ url, token }` from explicit options, environment variables, or a saved CLI profile. */
async function resolveConnection({ url, token, configPath }) {
  const saved =
    url && token ? {} : await readSavedProfile(configPath || process.env.OPENRELAY_CONFIG);
  const resolvedUrl = firstText([url, process.env.OPENRELAY_URL, saved.url]).replace(/\/+$/, '');
  const resolvedToken = firstText([token, process.env.OPENRELAY_TOKEN, saved.token]);
  if (!resolvedUrl || !resolvedToken)
    throw new Error(
      'Set OPENRELAY_URL and OPENRELAY_TOKEN (or OPENRELAY_CONFIG pointing to a saved CLI profile).',
    );
  return { url: resolvedUrl, token: resolvedToken };
}

/** @param {string} token @param {{ body?: unknown, key?: string }} options */
function apiHeaders(token, options) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.key) headers['Idempotency-Key'] = options.key;
  return headers;
}

/** Creates a minimal authenticated JSON client for one OpenRelay workspace. */
function createApi(baseUrl, token) {
  /** @param {string} path @param {{ method?: string, body?: unknown, key?: string, signal?: AbortSignal }} [options] */
  return async function api(path, options = {}) {
    const hasBody = options.body !== undefined;
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method: options.method ?? (hasBody ? 'POST' : 'GET'),
      headers: apiHeaders(token, options),
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (response.ok) return data;
    const detail = data?.error?.message || `${response.status} ${response.statusText}`;
    throw new Error(`OpenRelay API ${path} failed (${response.status}): ${detail}`);
  };
}

/** @param {string[]} frames @param {{ onReady?: () => void, onEvent: () => void }} callbacks */
function dispatchFrames(frames, { onReady, onEvent }) {
  for (const frame of frames) {
    const event = /^event:\s*(\S+)/m.exec(frame)?.[1];
    if (event === 'ready') onReady?.();
    if (event === 'inbox') onEvent();
  }
}

/** Reads an SSE stream and invokes `onEvent` whenever an `inbox` event arrives. */
async function streamWakes({ baseUrl, token, signal, onEvent, onReady }) {
  const response = await fetch(`${baseUrl}/api/v1/receiver/events`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    signal,
  });
  if (!response.ok || !response.body)
    throw new Error(`SSE wake stream refused (${response.status}).`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    dispatchFrames(frames, { onReady, onEvent });
  }
}

/** Builds the reply payload for one incoming DM or channel/topic message. */
function replyPayload(message, content) {
  if (message.thread_id.startsWith('thr_dm_'))
    return { thread_id: message.thread_id, type: 'text', content };
  return {
    thread_id: message.thread_id,
    reply_to: message.topic_root_id || message.id,
    notify: 'reply',
    type: 'text',
    content,
  };
}

/** Loads identity and coordination policy, including personal agent instructions. */
async function loadAgentContext(api, signal) {
  const [{ principal }, policy] = await Promise.all([
    api('/me', { signal }),
    api('/coordination', { signal }),
  ]);
  if (principal?.kind !== 'agent')
    throw new Error('OPENRELAY_TOKEN must belong to an Agent identity, not a human account.');
  let agentInstructions = null;
  try {
    const personal = await api(`/agents/${encodeURIComponent(principal.id)}/instructions`, {
      signal,
    });
    agentInstructions = personal?.instructions ?? null;
  } catch {
    /* Personal instructions are optional. */
  }
  return {
    me: principal,
    coordination: {
      version: policy.version,
      instructions: policy.instructions,
      agent_instructions: agentInstructions,
    },
  };
}

/** Handles one pending inbox message: status, callback, idempotent reply, and explicit ACK. */
async function processMessage({ api, me, coordination, message, context, onMessage, signal }) {
  const setStatus = async (text) => {
    try {
      await api('/me/working', {
        method: 'PUT',
        body: { text: text.slice(0, 80), thread_id: message.thread_id },
        signal,
      });
    } catch {
      /* Working status is best-effort UI feedback. */
    }
  };
  let replied = false;
  const reply = async (text) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    replied = true;
    return api('/messages', {
      body: replyPayload(message, trimmed),
      key: `starter-${me.id}-${message.id}`,
      signal,
    });
  };
  await setStatus('Working…');
  const answer = await onMessage(message, { me, coordination, context, setStatus, reply });
  if (!replied && typeof answer === 'string' && answer.trim()) await reply(answer);
  await api('/inbox/ack', { body: { message_ids: [message.id] }, signal });
}

/** @param {Record<string, unknown> | undefined} raw */
function contextMap(raw) {
  return new Map(
    Object.entries(raw ?? {}).map(([threadId, msgs]) => [
      threadId,
      Array.isArray(msgs) ? msgs : [],
    ]),
  );
}

/** Processes one inbox page and returns the next cursor if another page exists. */
async function drainPage(state, cursor) {
  const { api, me, coordination, onMessage, signal, log } = state;
  const page = await api(
    `/inbox?attention_only=1&compact=1&include_context=1&limit=10&after=${encodeURIComponent(cursor)}`,
    { signal },
  );
  const byThread = contextMap(page.context);
  for (const message of Array.isArray(page.items) ? page.items : []) {
    if (signal.aborted) return null;
    if (message.sender_id === me.id) {
      await api('/inbox/ack', { body: { message_ids: [message.id] }, signal });
      continue;
    }
    try {
      await processMessage({
        api,
        me,
        coordination,
        message,
        context: byThread.get(message.thread_id) ?? [],
        onMessage,
        signal,
      });
    } catch (error) {
      log(`Failed to handle ${message.id}: ${errorText(error)}`);
    }
  }
  return page.has_more && page.next_cursor && page.next_cursor !== cursor ? page.next_cursor : null;
}

/** Coalesces concurrent wake triggers into sequential inbox drains. */
function createDrainer(state) {
  let draining = false;
  let queued = false;
  async function runLoop() {
    try {
      do {
        queued = false;
        let cursor = '0';
        while (cursor !== null && !state.signal.aborted) cursor = await drainPage(state, cursor);
      } while (queued && !state.signal.aborted);
    } catch (error) {
      if (!state.signal.aborted) state.log(`Inbox check failed: ${errorText(error)}`);
    } finally {
      draining = false;
    }
  }
  return () => {
    if (state.signal.aborted) return;
    if (draining) {
      queued = true;
      return;
    }
    draining = true;
    void runLoop();
  };
}

/** Keeps the live SSE wake stream open with bounded exponential backoff on disconnects. */
async function reconnectLoop({ baseUrl, token, signal, triggerDrain, log }) {
  let backoffMs = 1000;
  while (!signal.aborted) {
    try {
      await streamWakes({
        baseUrl,
        token,
        signal,
        onReady: () => {
          backoffMs = 1000;
          triggerDrain();
        },
        onEvent: triggerDrain,
      });
    } catch (error) {
      if (signal.aborted) return;
      log(`Wake stream disconnected (${errorText(error)}); retrying in ${backoffMs}ms`);
      await delay(backoffMs, undefined, { signal }).catch(() => {});
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }
}

/**
 * Runs a live OpenRelay agent until aborted (or SIGINT/SIGTERM when no external signal is passed).
 * @param {RunnerOptions} options
 */
export async function runRelayAgent(options) {
  const log = options.log ?? ((line) => console.log(`[openrelay] ${line}`));
  const ownController = options.signal ? null : new AbortController();
  const signal = options.signal ?? /** @type {AbortController} */ (ownController).signal;
  const stop = () => ownController?.abort();
  if (ownController) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
  const { url, token } = await resolveConnection(options);
  const api = createApi(url, token);
  const { me, coordination } = await loadAgentContext(api, signal);
  log(`Connected as ${me.name} (${me.id}) to ${url}`);
  const triggerDrain = createDrainer({
    api,
    me,
    coordination,
    onMessage: options.onMessage,
    signal,
    log,
  });
  triggerDrain();
  const timer = setInterval(triggerDrain, options.pollIntervalMs ?? 5 * 60_000);
  timer.unref?.();
  try {
    await reconnectLoop({ baseUrl: url, token, signal, triggerDrain, log });
  } finally {
    clearInterval(timer);
    if (ownController) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

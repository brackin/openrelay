// @ts-check
// Native receiver mailbox drain: under a lease, runs each message through the engine, then
// sends and ACKs.
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requestJSON, instanceApi } from '../shared/transport.mjs';
import { readState, writeState } from '../shared/private-state.mjs';
import { route } from '../shared/routes.mjs';
import { InterruptedTurn } from './native-peer.mjs';

/**
 * What a native drain adds to the check result.
 * @typedef {{ model_started: boolean, acknowledged: number, model_finished_at: string | undefined, pending_after: false }} NativeDrain
 */
/** @typedef {ReturnType<typeof instanceApi>} InstanceCall */
/**
 * Holds the identity's receiver lease, renewing it every 30 seconds; losing it closes the engine.
 * @param {InstanceCall} call
 * @param {import('./native-runtime.mjs').NativeRuntime} engine
 */
async function holdLease(call, engine) {
  const holder = randomUUID();
  /** @type {any} */
  let held;
  let lost = false;
  /** @type {string | undefined} */
  let working;
  /** @type {Promise<void> | null | undefined} */ let renewal;
  const renew = async () => {
    const value = await call(route('take_receiver_lease'), {
      body: { holder, working_message_id: working },
      headers: held ? { 'X-OpenRelay-Receiver': held.fence } : {},
    });
    if (!value.acquired || (held && held.fence !== value.fence))
      throw Error('Another receiver owns this identity.');
    return value;
  };
  held = await renew();
  const timer = setInterval(() => {
    if (!renewal)
      renewal = renew()
        .catch(() => {
          lost = true;
          void engine.close();
        })
        .finally(() => (renewal = null));
  }, 30000);
  return {
    /** @type {string} */
    fence: held.fence,
    lost: () => lost,
    /** @param {string | undefined} id */
    setWorking: (id) => {
      working = id;
    },
    /** Stops renewing, waits for a renewal under way, then releases the lease. */
    async release() {
      clearInterval(timer);
      await renewal;
      await call(route('release_receiver_lease'), {
        body: { holder, fence: held.fence },
      }).catch(() => {});
    },
  };
}
/**
 * A drain under a lease: the instance, where results are saved, the engine, the lease fence
 * header, and whether the receiver stopped or lost its lease.
 * @typedef {{ call: InstanceCall, identity: import('./native-runtime.mjs').Identity, root: string,
 *   setWorking: (id: string | undefined) => void,
 *   engine: import('./native-runtime.mjs').NativeRuntime, headers: Record<string, string>, signal: AbortSignal | undefined, stopped: () => boolean }} Drain
 */
/** @type {(root: string, message: any) => string} */
const receiptPath = (root, message) => join(root, 'receipts', message.id + '.json');
/**
 * A message's saved result, which must belong to this connection and the message's thread.
 * @param {Drain} drain
 * @param {any} message
 */
async function savedReceipt({ root, identity }, message) {
  const receipt = await readState(receiptPath(root, message));
  if (
    receipt &&
    (receipt.principal_id !== identity.principal_id ||
      receipt.url !== identity.url ||
      receipt.thread_id !== message.thread_id)
  )
    throw Error('Saved result belongs to another connection.');
  return receipt;
}
// Some hosts include a draft followed by the final decision on its own line.
// Never publish the discarded draft. An inline mention is ordinary message text.
/** @param {string} text */
function nativeReply(text) {
  const last = text.trimEnd().split('\n').at(-1)?.trim();
  return last === '[openrelay:no-reply]' ? null : text;
}
/**
 * Runs the engine on a message once: its queued receipt is saved before the turn and its
 * result after, so a retry never reruns tools.
 * @param {Drain} drain
 * @param {any} message
 * @param {{saved:any,context:any}} input An unfinished receipt and the verified wake context.
 */
async function runMessage(
  { root, identity, call, engine, setWorking },
  message,
  { saved, context },
) {
  const path = receiptPath(root, message);
  const receipt = saved ?? {
    message_id: message.id,
    thread_id: message.thread_id,
    url: identity.url,
    principal_id: identity.principal_id,
    phase: 'queued',
  };
  await writeState(path, receipt);
  const checkpoint = {
    ...receipt,
    save: async (patch) => {
      Object.assign(receipt, patch);
      await writeState(path, receipt);
    },
  };
  const { thread } = await call(route('read_thread', message.thread_id), {
    query: '?metadata_only=1',
  });
  setWorking(message.id);
  let text;
  try {
    text = await engine.run({ message, thread, checkpoint, ...context });
  } finally {
    setWorking(undefined);
  }
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16384)
    throw Error('Native task must return a nonempty answer within 16384 UTF-8 bytes.');
  const completed = {
    ...receipt,
    phase: 'completed',
    content: nativeReply(text),
    reply_notify: 'reply',
    completed_at: new Date().toISOString(),
  };
  await writeState(path, completed);
  return completed;
}
/**
 * Sends a completed result (unless it is no reply), ACKs the message and records the ACK.
 * @param {Drain} drain
 * @param {any} message
 * @param {any} receipt
 */
async function deliver({ root, call, headers }, message, receipt) {
  // Keep the saved audience on retries, including results completed by older clients.
  const mentions = receipt.reply_mentions ?? (message.mentions?.length ? [message.sender_id] : []);
  if (receipt.content !== null)
    await call(route('send_message'), {
      send: true,
      idempotencyKey: 'native-reply-' + message.id,
      headers,
      body: {
        thread_id: message.thread_id,
        type: 'text',
        content: receipt.content,
        reply_to: message.id,
        ...(receipt.reply_notify === 'reply'
          ? { notify: 'reply' }
          : mentions.length
            ? { mentions }
            : {}),
      },
    });
  await call(route('ack_message', message.id), { headers });
  receipt.phase = 'acked';
  await writeState(receiptPath(root, message), receipt);
}
/** @type {(message: any) => boolean} */
const validIdentity = (message) =>
  /^msg_[A-Za-z0-9_]+$/.test(message.id || '') &&
  /^thr_[A-Za-z0-9_]+$/.test(message.thread_id || '');
/**
 * Handles one pending message: runs it unless its result was saved, then delivers it.
 * Returns whether it ran a model turn.
 * @param {Drain} drain
 * @param {any} message
 */
async function processMessage(drain, message, context) {
  if (drain.stopped()) throw Error('Receiver stopped or lost its lease; inputs remain pending.');
  if (!validIdentity(message)) throw Error('Invalid message identity.');
  const saved = await savedReceipt(drain, message);
  const run = saved?.phase !== 'completed' && saved?.phase !== 'acked';
  const receipt = run ? await runMessage(drain, message, { saved, context }) : saved;
  if (drain.stopped()) throw Error('Receiver lost its lease; saved result is retained.');
  await deliver(drain, message, receipt);
  return run;
}
function mailboxContext(page, id) {
  if (!Array.isArray(page.items)) throw Error('Invalid pending mailbox page.');
  if (page.context && page.context.principal?.id !== id)
    throw Error('Mailbox identity changed. Messages remain pending.');
  return { recipientName: page.context?.principal?.name, coordination: page.context?.coordination };
}
/**
 * Processes pending pages until one is empty or the receiver stops. A message whose turn was
 * interrupted stays pending without holding up the others, and is reported at the end.
 * @param {Drain} drain
 * @returns {Promise<NativeDrain>}
 */
async function drainMailbox(drain) {
  /** @type {string[]} */
  const interrupted = [];
  let processed = 0,
    modelTurns = 0,
    after = '0',
    more = true;
  while (more && !drain.signal?.aborted) {
    // Historical quiet FYIs remain readable during active tasks, without starting
    // automatic model turns when a new addressed message wakes this receiver.
    const page = await drain.call(route('check_inbox'), {
      query: `?after=${after}&limit=20&attention_only=1&include_context=1`,
    });
    const context = mailboxContext(page, drain.identity.principal_id);
    for (const message of page.items) {
      const ran = await processMessage(drain, message, context).catch((error) => {
        if (error instanceof InterruptedTurn) return null;
        throw error;
      });
      if (ran === null) interrupted.push(message.id);
      else processed++;
      if (ran) modelTurns++;
    }
    after = page.next_cursor;
    more = page.items.length > 0;
  }
  if (interrupted.length)
    throw new InterruptedTurn(
      `Interrupted before a result was saved: ${interrupted.join(', ')}. Check what the agent already did, then run openrelay ack with each ID. Other messages are still answered.`,
    );
  return {
    model_started: modelTurns > 0,
    acknowledged: processed,
    model_finished_at: modelTurns ? new Date().toISOString() : undefined,
    pending_after: false,
  };
}
/**
 * Each result is fsynced before sending. Retrying a send or ACK never reruns tools.
 * @param {{ identity: import('./native-runtime.mjs').Identity, root: string, engine: import('./native-runtime.mjs').NativeRuntime,
 *   request?: typeof requestJSON }} options
 * @returns {Promise<NativeDrain>}
 */
export async function drainNative({ identity, root, engine, request = requestJSON }) {
  const call = instanceApi(identity, request),
    { signal } = engine;
  const lease = await holdLease(call, engine);
  try {
    return await drainMailbox({
      call,
      identity,
      root,
      engine,
      headers: { 'X-OpenRelay-Receiver': lease.fence },
      setWorking: lease.setWorking,
      signal,
      stopped: () => Boolean(signal?.aborted) || lease.lost(),
    });
  } finally {
    await lease.release();
  }
}
